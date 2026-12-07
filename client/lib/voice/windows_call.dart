import 'dart:async';
import 'dart:convert';
import 'dart:collection';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:crypto/crypto.dart';

import 'recovery_worker.dart';

import '../data/secure_store.dart';

import 'package:http/http.dart' as http;

import 'call_transport.dart';
import 'connection_epoch.dart';
import 'pending_session_ends.dart';
import 'segmenter.dart';
import 'playback_latency.dart';
import 'voice_preferences.dart';
import 'vad.dart';

class WindowsCall extends CallTransport {
  WindowsCall({
    MethodChannel? channel,
    Future<WebSocket> Function(String, Map<String, String>)? connect,
    SileroVad Function()? createVad,
    int Function()? nowMilliseconds,
    Directory? recoveryDirectory,
  }) : _audio = channel ?? const MethodChannel('sumoer/audio'),
       _connectSocket = connect ?? _openSocket,
       _createVad = createVad ?? SileroVad.new,
       _now = nowMilliseconds ?? _wallClock,
       _recoveryDirectory =
           recoveryDirectory ??
           Directory(
             '${Platform.environment["USERPROFILE"] ?? Directory.systemTemp.path}/.sumoer-companion/voice-recovery',
           ) {
    _audio.setMethodCallHandler((call) async {
      if (call.method == 'event') {
        _native(Map<String, dynamic>.from(call.arguments as Map));
      }
    });
  }
  static int _wallClock() => DateTime.now().millisecondsSinceEpoch;
  final int Function() _now;
  final Directory _recoveryDirectory;
  RecoveryWorker? _journal;
  Map<String, dynamic> _pendingRecovery = {};
  Future<void> _deliverySerial = Future.value();
  bool _captureSuspended = false;
  bool _reliable = false, _attached = false, _captureStarted = false;
  final _audioOffsets = <String, int>{};
  int? _disconnectedAt;
  final _chunkCounts = <String, int>{};
  final _enqueuedAudio = <String>{};
  final _sentDeliveries = <String>{};
  File get _activeRecovery => File('${_recoveryDirectory.path}/active.json');
  final MethodChannel _audio;
  final Future<WebSocket> Function(String, Map<String, String>) _connectSocket;
  final SileroVad Function() _createVad;
  static Future<WebSocket> _openSocket(
    String url,
    Map<String, String> headers,
  ) => WebSocket.connect(
    url,
    headers: headers,
    compression: CompressionOptions.compressionOff,
  );
  final _events = StreamController<Map<String, dynamic>>.broadcast();
  final _secure = const SecureStore();
  late final _ends = PendingSessionEnds(
    read: () => _secure.read(key: 'pendingSessionEnds'),
    write: (value) => _secure.write(key: 'pendingSessionEnds', value: value),
  );
  final _connections = ConnectionEpoch<WebSocket>();
  WebSocket? _socket;
  StreamSubscription? _subscription;
  SileroVad? _vad;
  UtteranceSegmenter? _segmenter;
  Map<String, dynamic> _config = {};
  String _state = 'closed';
  int _generation = 0, _startedAt = 0, _frameAt = 0, _lastActivity = 0;
  bool _closing = false,
      _disposed = false,
      _greeted = false,
      _endingResponse = false;
  Uint8List _pending = Uint8List(0);
  final _captureFrames =
      Queue<({Uint8List pcm, int at, int received, int? monotonicMs})>();
  final _latency = PlaybackLatency();
  Object? _capturePump;
  int _captureEpoch = 0;
  String? _response, _search, _searchResponse;
  final _candidates = <String, String>{}, _timeouts = <String, Timer>{};
  String? _pausedResponse;
  final _cancelled = <String>{}, _playbackStarted = <String>{};
  final _remaining = <int>{};
  Timer? _timer, _retry;
  Future<void> _serial = Future.value();
  Future<void>? _stopping;
  bool _syncing = false;
  bool _syncAgain = false;
  int _queuedActions = 0, _queuedMessageBytes = 0;
  @override
  Stream<Map<String, dynamic>> get events => _events.stream;
  void _emit(Map<String, dynamic> value) {
    if (!_disposed) _events.add(value);
  }

  /// Observes memory only; unlike attach(), never syncs pending end markers.
  Map<String, dynamic> get agentSummary => {
    'available': true,
    'state': _state,
    'attached': _attached,
    'captureStarted': _captureStarted,
    'captureSuspended': _captureSuspended,
    'recoverable': _pendingRecovery.isNotEmpty,
    'queuedActions': _queuedActions,
    'queuedMessageBytes': _queuedMessageBytes,
  };

  Map<String, dynamic> _snapshot() => {
    'state': _state,
    'captureSuspended': _captureSuspended,
    'sessionId': _config['sessionId'],
    'startedAt': _startedAt,
    'config': _configPublic,
    ..._recoverySnapshot(),
  };
  Map<String, dynamic> _recoverySnapshot() => _pendingRecovery;
  Map<String, dynamic> get _configPublic => Map.fromEntries(
    _config.entries.where((v) => v.key != 'cookie' && v.key != 'origin'),
  );
  void _setState(String state) {
    _state = state;
    _emit({'event': 'state', ..._snapshot()});
  }

  @override
  Future<Map<String, dynamic>> attach() async {
    unawaited(_syncEnds());
    if (_journal == null) {
      _pendingRecovery = await RecoveryWorker.readPending(_activeRecovery);
    } else if (_journal!.ended) {
      _pendingRecovery = {};
    }
    return _snapshot();
  }

  Map<String, dynamic> _metadata(String type) => {
    'type': type,
    'sessionId': _config['sessionId'],
    'provider': 'deepseek',
    'sleepMode': _config['sleepMode'] == true,
    'contextRounds': _config['contextRounds'] ?? 50,
  };
  Future<void> _send(Map<String, dynamic> value) {
    final next = _deliverySerial.then((_) => _sendDurably(value));
    _deliverySerial = next.catchError((Object error) {});
    return next;
  }

  Future<void> _sendDurably(Map<String, dynamic> value) async {
    try {
      final type = value['type'];
      if (type != 'session_attach' && _journal != null) {
        if (type == 'playback_progress') {
          final old = _journal!.playback;
          if (old['responseId'] == value['responseId'] &&
              old['sequence'] == value['sequence'] &&
              (value['playedBytes'] as int) - (old['playedBytes'] as int) <
                  12000) {
            return;
          }
          await _journal!.progress(
            '${value['responseId']}',
            value['sequence'] as int,
            value['playedBytes'] as int,
          );
        }
        value = await _journal!.stage(value);
      }
      if (_socket?.readyState == WebSocket.open &&
          (type == 'session_attach' || _attached)) {
        if (value['deliveryId'] == null ||
            _sentDeliveries.add('${value['deliveryId']}')) {
          _socket!.add(jsonEncode(value));
        }
        if (type != 'session_attach' && !_reliable) {
          await _journal?.ack('${value['deliveryId']}');
        }
      }
    } catch (_) {
      unawaited(_fatal('语音本地恢复记录无法保存或缓存已满，通话已停止，已保存内容仍保留'));
    }
  }

  Future<void> _flushDeliveries() async {
    for (final message
        in await _journal?.pending() ?? <Map<String, dynamic>>[]) {
      if (_socket?.readyState != WebSocket.open) break;
      if (_sentDeliveries.add('${message['deliveryId']}')) {
        _socket!.add(jsonEncode(message));
      }
      await Future<void>.delayed(Duration.zero);
      if (!_reliable) await _journal!.ack('${message['deliveryId']}');
    }
  }

  void _queue(Future<void> Function() action, {int bytes = 0}) {
    if (_closing) return;
    if (_queuedActions >= 128 ||
        _queuedMessageBytes + bytes > 16 * 1024 * 1024) {
      unawaited(_fatal('语音响应处理积压，通话已停止'));
      return;
    }
    ++_queuedActions;
    _queuedMessageBytes += bytes;
    final generation = _generation;
    _serial = _serial
        .then((_) async {
          if (generation == _generation && !_closing) await action();
        })
        .catchError((Object e) {
          if (generation == _generation && !_closing) {
            unawaited(_fatal('语音处理失败，请重新连接'));
          }
        })
        .whenComplete(() {
          --_queuedActions;
          _queuedMessageBytes -= bytes;
        });
  }

  // The native control worker serializes hardware operations. Dispatch stop
  // immediately so its cancellation epoch can invalidate an in-flight startup.
  Future<void> _audioControl(String method, {int? generation}) async {
    if (generation != null && (generation != _generation || _closing)) return;
    final watch = Stopwatch()..start();
    try {
      await _audio.invokeMethod<void>(method);
    } finally {
      _emit({
        'event': 'diagnostics',
        'phase': 'native_audio_$method',
        'elapsedMs': watch.elapsedMilliseconds,
      });
    }
  }

  Future<void> _fatal(String message) async {
    _emit({'event': 'error', 'message': message});
    await stop(reason: 'fault');
  }

  Future<void> _pauseForNetwork() async {
    if (_captureSuspended || _closing) return;
    _captureSuspended = true;
    final suspended = _audioControl('suspendCapture');
    _segmenter?.suspend();
    _clearCapture();
    await suspended;
    try {
      await _journal?.suspendCapture();
    } catch (_) {
      await _fatal('录音已暂停，语音恢复状态保存失败；已有内容仍保留');
      return;
    }
    _emit({
      'event': 'message',
      'message': {
        'type': 'status',
        'state': 'connecting',
        'captureSuspended': true,
        'text': '录音已暂停，已保存的话语会自动补传',
      },
    });
    _setState(_state);
  }

  @override
  Future<void> start(Map<String, dynamic> config) async {
    if (_state != 'closed' || _closing) throw StateError('上次通话尚未关闭');
    final endpoint = Uri.parse('${config['url']}');
    if (!['wss', 'ws'].contains(endpoint.scheme) ||
        endpoint.path != '/api/voice' ||
        endpoint.userInfo.isNotEmpty ||
        endpoint.hasQuery ||
        endpoint.hasFragment ||
        endpoint.scheme == 'ws' &&
            !['127.0.0.1', 'localhost', '::1'].contains(endpoint.host)) {
      throw ArgumentError('语音必须连接安全的当前服务');
    }
    final origin = Uri.parse('${config['origin']}');
    // Dart supplies HTTP(S) defaults, but a WS(S) URI without a port has 0.
    // Preserve explicit ports, including 0, rather than treating them as absent.
    final endpointPort = endpoint.hasPort
        ? endpoint.port
        : (endpoint.scheme == 'wss' ? 443 : 80);
    if (origin.host != endpoint.host ||
        origin.port != endpointPort ||
        origin.scheme != (endpoint.scheme == 'wss' ? 'https' : 'http')) {
      throw ArgumentError('语音地址与服务不一致');
    }
    final generation = ++_generation;
    _closing = false;
    _setState('connecting');
    _config = {'speechVolume': _config['speechVolume'], ...config};
    _normalizePreferences();
    unawaited(_syncEnds());
    final journalName =
        '${sha256.convert(utf8.encode('${config['origin']}|${config['dataIdentity']}|${config['recoveryScope']}|${config['sessionId']}'))}.json';
    final previousJournal = _journal;
    _journal = null;
    await previousJournal?.close();
    if (generation != _generation || _closing) return;
    final openedJournal = await RecoveryWorker.open(
      File('${_recoveryDirectory.path}/$journalName'),
      maxBytes:
          VoicePreferences.recoveryCacheMiB(_config['recoveryCacheMiB']) *
          1024 *
          1024,
    );
    if (generation != _generation || _closing) {
      await openedJournal.close();
      return;
    }
    _journal = openedJournal;
    await _recoveryDirectory.create(recursive: true);
    final activeTemp = File('${_activeRecovery.path}.$generation.tmp');
    await activeTemp.writeAsString(
      jsonEncode({
        'sessionId': config['sessionId'],
        'origin': config['origin'],
        'dataIdentity': config['dataIdentity'],
        'recoveryScope': config['recoveryScope'],
        'journal': journalName,
      }),
      flush: true,
    );
    if (generation != _generation || _closing) {
      await activeTemp.delete();
      return;
    }
    await activeTemp.rename(_activeRecovery.path);
    if (generation != _generation || _closing) return;
    _pendingRecovery = {
      'pendingRecoverySessionId': config['sessionId'],
      'pendingRecoveryMetadata': {
        'sessionId': config['sessionId'],
        'origin': config['origin'],
        'dataIdentity': config['dataIdentity'],
        'recoveryScope': config['recoveryScope'],
        'journal': journalName,
      },
    };
    _reliable = false;
    _attached = false;
    _disconnectedAt = null;
    _chunkCounts.clear();
    _enqueuedAudio.clear();
    _audioOffsets.clear();
    _captureStarted = false;
    _captureSuspended = _journal!.captureSuspended;
    _startedAt = _now();
    _lastActivity = _startedAt;

    _greeted = _journal!.greeted;
    final interruptedCapture = _journal!.interruptedCapture;
    if (interruptedCapture != null) await _journal!.stage(interruptedCapture);
    _frameAt = 0;
    _pending = Uint8List(0);
    _cancelled
      ..clear()
      ..addAll(_journal!.cancelled);
    _playbackStarted.clear();
    _latency.clear();
    _setState('connecting');
    try {
      await _applySpeechVolume();
      if (generation != _generation || _closing) return;
      final vad = _createVad();
      _vad = vad;
      final vadWatch = Stopwatch()..start();
      await vad.initialize();
      _emit({
        'event': 'diagnostics',
        'phase': 'vad_initialize',
        'elapsedMs': vadWatch.elapsedMilliseconds,
      });
      if (generation != _generation || _closing) {
        vad.dispose();
        if (identical(_vad, vad)) _vad = null;
        return;
      }
      _segmenter = UtteranceSegmenter(
        '${config['sessionId']}',
        initialSequence: _journal!.utteranceSequence,
        onLastVoice: _latency.voice,
        onStart: (id) => _queue(() async {
          await _journal!.reserveUtterance(id);
          await _audio.invokeMethod('stopCue');
          if (_response != null && _playbackStarted.contains(_response)) {
            final response = _response!;
            final candidate = _candidates.putIfAbsent(id, () => response);
            if (candidate == response && !_cancelled.contains(response)) {
              // A continued capture must not expire on a previous ASR deadline.
              _timeouts.remove(id)?.cancel();
              _pausedResponse = response;
              await _audio.invokeMethod('pause');
              _emit({'event': 'diagnostics', 'phase': 'interruption_pause'});
            }
          }
        }),
        onSegment: (id, pcm, append, endedAt) => _queue(() async {
          await _send({
            ..._metadata('utterance'),
            'utteranceId': id,
            'chunkIndex': _chunkCounts.update(
              id,
              (n) => n + 1,
              ifAbsent: () => 0,
            ),
            'audio': base64Encode(pcm),
            'append': append,
            'finalize': false,
            'endedAt': endedAt,
            if (_candidates[id] != null)
              'interruptionResponseId': _candidates[id],
          });
          pcm.fillRange(0, pcm.length, 0);
        }),
        onFinalize: (id, endedAt) => _queue(() async {
          await _send({
            'type': 'utterance_finalize',
            'chunkCount': (_chunkCounts[id] ?? -1) + 1,
            'sessionId': _config['sessionId'],
            'utteranceId': id,
            'endedAt': endedAt,
            if (_candidates[id] != null)
              'interruptionResponseId': _candidates[id],
          });
          if (_candidates.containsKey(id)) {
            _timeouts.remove(id)?.cancel();
            _timeouts[id] = Timer(
              const Duration(seconds: 10),
              () => _queue(() => _abandon(id)),
            );
          }
          await _cue('end');
        }),
      );
      _segmenter!.setSensitivity(_config['interruptionSensitivity']);
      try {
        await _connect(generation, 0);
      } catch (error) {
        if (_authFailure(error)) {
          await _fatal('通话连接授权已失效，录音已停止，请重新连接服务器');
          return;
        }
        _scheduleReconnect(generation, 0);
      }
      if (generation != _generation || _closing) return;
      _timer = Timer.periodic(const Duration(seconds: 1), (_) {
        if (_disconnectedAt != null &&
            _state != 'connected' &&
            _now() - _disconnectedAt! >=
                VoicePreferences.recoveryWindowSeconds(
                      _config['recoveryWindowSeconds'],
                    ) *
                    1000) {
          unawaited(_pauseForNetwork());
          return;
        }
        if (_state == 'connected' &&
            !_captureSuspended &&
            VoicePreferences.expired(
              _config['autoEnd'] == true,
              _lastActivity,
              _now(),
              _config['autoEndMinutes'],
            )) {
          unawaited(stop(reason: 'silence'));
          return;
        }
        if (_search != null && _candidates.isEmpty && _frameAt % 3 == 0) {
          _queue(() => _cue(_search!));
        }
      });
    } catch (e) {
      if (generation == _generation) {
        await stop(reason: 'fault');
        rethrow;
      }
    }
  }

  Future<void> _connect(int generation, int attempt) async {
    if (generation != _generation || _closing) return;
    final connectWatch = Stopwatch()..start();
    var abandoned = false;
    final pending = _connectSocket('${_config['url']}', {
      'Origin': '${_config['origin']}',
      'Cookie': '${_config['cookie']}',
    });
    // Future.timeout does not cancel an OS handshake. Retain ownership of a
    // late success, including after hang-up, so it cannot become an orphan.
    unawaited(
      pending.then<void>((lateSocket) {
        if (abandoned || generation != _generation || _closing) {
          unawaited(lateSocket.close());
        }
      }, onError: (Object error, StackTrace stack) {}),
    );
    final socket = await pending.timeout(
      const Duration(seconds: 10),
      onTimeout: () {
        abandoned = true;
        throw TimeoutException('语音连接超时');
      },
    );
    _emit({
      'event': 'diagnostics',
      'phase': 'websocket_connect',
      'elapsedMs': connectWatch.elapsedMilliseconds,
    });
    if (generation != _generation || _closing) {
      await socket.close();
      return;
    }
    _socket = socket;
    final epoch = _connections.adopt(socket);
    socket.pingInterval = const Duration(seconds: 20);
    _subscription = socket.listen(
      (raw) {
        if (!_connections.matches(socket, epoch)) return;
        if (raw is! String || raw.length > 8 * 1024 * 1024) {
          unawaited(_fatal('语音响应异常，通话已停止'));
          return;
        }
        _queue(
          () => _message(Map<String, dynamic>.from(jsonDecode(raw) as Map)),
          bytes: raw.length,
        );
      },
      onDone: () => _disconnected(generation, attempt, socket, epoch),
      onError: (_) => _disconnected(generation, attempt, socket, epoch),
      cancelOnError: true,
    );
    _reliable = false;
    _attached = false;
    _sentDeliveries.clear();
    await _send({
      'type': 'session_attach',
      'sessionId': _config['sessionId'],
      'recoveryVersion': 1,
      'afterEventId': _journal?.afterEventId ?? 0,
      'cancelledResponseIds': _journal?.cancelled ?? [],
      'playback': _journal?.playback ?? {},
    });
    if (!_captureStarted) {
      await _audioControl(
        _captureSuspended ? 'startPlayback' : 'start',
        generation: generation,
      );
      _captureStarted = true;
      for (final cached
          in await _journal?.cachedPlayback() ?? <Map<String, dynamic>>[]) {
        await _message(cached, restored: true);
      }
    }
    if (generation != _generation || _closing) return;
    if (!_connections.matches(socket, epoch)) return;
    if (socket.readyState != WebSocket.open) {
      _disconnected(generation, attempt, socket, epoch);
      return;
    }
    _setState('connected');
    if (!_greeted) {
      _greeted = true;
      await _cue('connected');
      if (generation != _generation ||
          _closing ||
          !_connections.matches(socket, epoch)) {
        return;
      }
      await _send(_metadata('greeting'));
    }
  }

  void _disconnected(int generation, int attempt, WebSocket socket, int epoch) {
    if (generation != _generation ||
        _closing ||
        !_connections.disconnect(socket, epoch)) {
      return;
    }
    _socket = null;
    _scheduleReconnect(generation, attempt);
  }

  bool _authFailure(Object error) =>
      error is WebSocketException &&
      RegExp(r'\b(401|403)\b').hasMatch(error.message);

  void _scheduleReconnect(int generation, int attempt) {
    if (generation != _generation || _closing) return;
    _setState('connecting');
    _disconnectedAt ??= _now();
    if (_now() - _disconnectedAt! >=
        VoicePreferences.recoveryWindowSeconds(
              _config['recoveryWindowSeconds'],
            ) *
            1000) {
      unawaited(_pauseForNetwork());
    }
    _retry?.cancel();
    _retry = Timer(
      Duration(
        milliseconds:
            min(10000, 1000 * (1 << min(attempt, 3))) + Random().nextInt(251),
      ),
      () async {
        try {
          await _connect(generation, attempt + 1);
        } catch (_) {
          if (generation == _generation && !_closing) {
            _scheduleReconnect(generation, attempt + 1);
          }
        }
      },
    );
  }

  void _native(Map<String, dynamic> event) {
    if (event['type'] == 'progress') {
      final id = '${event['responseId']}';
      final sequence = (event['sequence'] as num).toInt(),
          bytes =
              (event['playedBytes'] as num).toInt() +
              (_audioOffsets['$id:${event['sequence']}'] ?? 0);
      if (bytes > 0 && _playbackStarted.add(id)) {
        final elapsed = _latency.played(
          id,
          (event['monotonicMs'] as num?)?.toInt(),
        );
        _send({
          'type': 'playback_started',
          'responseId': id,
          if (elapsed != null) ...{
            'clientSpeechEndToPlaybackMs': elapsed,
            'clientPlaybackEvidence': 'device-playback-head',
          },
        });
      }
      _send({
        'type': 'playback_progress',
        'responseId': id,
        'sequence': sequence,
        'playedBytes': bytes,
      });
      if (event['complete'] == true && id == _response) {
        _remaining.remove(sequence);
        _checkComplete();
      }
    } else if (event['type'] == 'capture') {
      if (_closing ||
          _captureSuspended ||
          !['connected', 'connecting'].contains(_state)) {
        return;
      }
      final pcm = event['pcm'] as Uint8List;
      // DMO may deliver several fresh audio blocks in a single window turn.
      // Storage capacity is separate from the 320ms wall-clock processing
      // deadline below: fresh batches can drain quickly without ending a call.
      if (pcm.length +
              _pending.length +
              _captureFrames.length * 1024 +
              (_capturePump == null ? 0 : 1024) >
          32768) {
        _emit({
          'event': 'diagnostics',
          'phase': 'capture_overflow',
          'queuedFrames': _captureFrames.length,
          'incomingBytes': pcm.length,
        });
        unawaited(_fatal('本地语音处理积压，通话已停止'));
        return;
      }
      final input = Uint8List(_pending.length + pcm.length)
        ..setAll(0, _pending)
        ..setAll(_pending.length, pcm);
      var offset = 0;
      while (offset + 1024 <= input.length) {
        final frame = Uint8List.fromList(input.sublist(offset, offset + 1024));
        offset += 1024;
        _frameAt += 32;
        final nativeAt = (event['monotonicMs'] as num?)?.toInt();
        _captureFrames.add((
          pcm: frame,
          at: _frameAt,
          received: _now(),
          monotonicMs: nativeAt == null
              ? null
              : nativeAt - (input.length - offset) ~/ 32,
        ));
      }
      _pending = Uint8List.fromList(input.sublist(offset));
      if (_capturePump == null) unawaited(_processCapture());
    } else if (event['type'] == 'error') {
      unawaited(_fatal('${event['message']}'));
    } else if (event['type'] == 'diagnostics') {
      _emit({'event': 'diagnostics', ...event});
    }
  }

  void _clearCapture() {
    _latency.clear();
    ++_captureEpoch;
    for (final frame in _captureFrames) {
      frame.pcm.fillRange(0, frame.pcm.length, 0);
    }
    _captureFrames.clear();
    _pending.fillRange(0, _pending.length, 0);
    _pending = Uint8List(0);
    _capturePump = null;
  }

  Future<void> _processCapture() async {
    final token = Object();
    _capturePump = token;
    final epoch = _captureEpoch, generation = _generation;
    final vad = _vad;
    try {
      while (_captureFrames.isNotEmpty &&
          epoch == _captureEpoch &&
          generation == _generation &&
          !_closing &&
          ['connected', 'connecting'].contains(_state)) {
        final frame = _captureFrames.removeFirst();
        try {
          if (_now() - frame.received > 320) {
            _emit({
              'event': 'diagnostics',
              'phase': 'capture_stall',
              'elapsedMs': _now() - frame.received,
              'queuedFrames': _captureFrames.length,
            });
            throw StateError('本地语音处理积压');
          }
          final p = await vad!.probability(frame.pcm);
          if (epoch != _captureEpoch || generation != _generation || _closing) {
            return;
          }
          if (_now() - frame.received > 320) {
            _emit({
              'event': 'diagnostics',
              'phase': 'capture_stall',
              'elapsedMs': _now() - frame.received,
              'queuedFrames': _captureFrames.length,
            });
            throw StateError('本地语音处理积压');
          }
          _segmenter?.push(
            frame.pcm,
            p,
            frame.at,
            monotonicMs: frame.monotonicMs,
          );
          if (frame.at % 128 == 0) {
            final data = ByteData.sublistView(frame.pcm);
            double energy = 0;
            for (var i = 0; i < 512; i++) {
              final sample = data.getInt16(i * 2, Endian.little) / 32768;
              energy += sample * sample;
            }
            _emit({'event': 'level', 'level': min(1, sqrt(energy / 512) * 6)});
          }
        } finally {
          frame.pcm.fillRange(0, frame.pcm.length, 0);
        }
      }
    } catch (_) {
      if (epoch == _captureEpoch && generation == _generation && !_closing) {
        unawaited(_fatal('本地人声检测失败或处理积压，通话已停止'));
      }
    } finally {
      if (identical(_capturePump, token)) _capturePump = null;
    }
  }

  Future<void> _message(Map<String, dynamic> m, {bool restored = false}) async {
    final type = m['type'], id = '${m['responseId'] ?? ''}';
    if (type == 'delivery_ack') {
      await _journal?.ack('${m['deliveryId']}');
      return;
    }
    if (type == 'interrupted' ||
        type == 'interruption_result' &&
            _candidates['${m['utteranceId']}'] == id &&
            id == _response &&
            m['confirmed'] == true &&
            m['reason'] == 'speech') {
      await _journal?.cancel(id);
    }
    if (!restored &&
        type != 'session_attached' &&
        !(await _journal?.receive(m) ?? true)) {
      return;
    }
    if (type == 'transcript' &&
        m['role'] == 'user' &&
        m['final'] == true &&
        !_cancelled.contains(id)) {
      _latency.bind('${m['utteranceId'] ?? ''}', id);
    }
    if (type == 'session_attached') {
      if (m['sessionId'] == _config['sessionId'] && m['status'] == 'ended') {
        await _fatal('本次通话已结束，请重新发起通话');
        return;
      }
      _attached = true;
      _reliable = m['recoveryVersion'] == 1;
      _disconnectedAt = null;
      await _flushDeliveries();
      return;
    }
    if (_journal?.completed(id) == true &&
        ['audio', 'response_end'].contains(type)) {
      return;
    }
    if (_cancelled.contains(id) &&
        !['interruption_result', 'interrupted', 'transcript'].contains(type)) {
      return;
    }
    if (type == 'interruption_result') {
      final uid = '${m['utteranceId']}';
      final candidate = _candidates[uid];
      if (candidate == id &&
          id == _response &&
          m['confirmed'] == true &&
          m['reason'] == 'speech') {
        // Native cancel drains final clock receipts before its future resolves.
        // Mark cancellation first so those receipts cannot complete the reply.

        _cancelled.add(id);
        _latency.retire(id);
        _pausedResponse = null;
        _emit({'event': 'diagnostics', 'phase': 'interruption_confirm'});
        _endingResponse = false;
        await _audio.invokeMethod('cancel');
        _remaining.clear();
        _response = null;
        _endingResponse = false;
        _timeouts.remove(uid)?.cancel();
        _candidates.remove(uid);
        _send({
          'type': 'interruption_commit',
          'responseId': id,
          'utteranceId': uid,
        });
      } else if (candidate == id) {
        await _abandon(uid);
      }
    } else if (type == 'audio') {
      if (_journal?.completed(id) == true) return;
      if (_cancelled.contains(id) || _response != null && _response != id) {
        return;
      }
      if (m['format'] != 'pcm_s16le' ||
          m['sampleRate'] != null && m['sampleRate'] != 24000) {
        throw StateError('不支持的语音输出格式');
      }
      if (_response != id) {
        _response = id;
        _endingResponse = false;
        _remaining.clear();
      }
      final sequence = (m['sequence'] as num).toInt();
      if (!_enqueuedAudio.add('$id:$sequence')) return;
      var pcm = base64Decode('${m['audio']}');
      final checkpoint = _journal?.playback ?? {};
      if (restored && checkpoint['responseId'] == id) {
        final playedSequence = checkpoint['sequence'] as int;
        if (sequence < playedSequence) return;
        if (sequence == playedSequence) {
          final offset = min(pcm.length, checkpoint['playedBytes'] as int);
          _audioOffsets['$id:$sequence'] = offset;
          pcm = Uint8List.fromList(pcm.sublist(offset));
          if (pcm.isEmpty) return;
        }
      }
      _remaining.add(sequence);
      _search = null;
      await _audio.invokeMethod('stopCue');
      await _audio.invokeMethod('enqueue', {
        'responseId': id,
        'sequence': sequence,
        'pcm': pcm,
      });
      return;
    } else if (type == 'response_end') {
      if (!_cancelled.contains(id)) {
        _response ??= id;
        _endingResponse = true;
        await _audio.invokeMethod('end', {'responseId': id});
        _checkComplete();
      }
    } else if (type == 'interrupted') {
      _cancelled.add(id);
      _latency.retire(id);
      if (_searchResponse == id) {
        _search = null;
        _searchResponse = null;
        await _audio.invokeMethod('stopCue');
      }
      if (_response == id) {
        _endingResponse = false;
        await _audio.invokeMethod('cancel');
        _response = null;
        _remaining.clear();
        _clearCandidates();
      }
    } else if (type == 'status') {
      final stage = '${m['stage']}';
      if (['search_quick', 'search_read', 'search_deep'].contains(stage)) {
        _searchResponse = id;
        _search = ['search_read', 'search_deep'].contains(stage)
            ? 'search-deep'
            : 'search-quick';
        if (_candidates.isEmpty) await _cue(_search!);
      }
      if (_search != null &&
          (stage == 'search_complete' || m['state'] == 'listening')) {
        _search = null;
        await _audio.invokeMethod('stopCue');
      }
    } else if (type == 'transcript' &&
        m['role'] == 'user' &&
        m['final'] == true) {
      _lastActivity = _now();
    } else if (type == 'error') {
      _latency.retire(id);
      for (final uid in _candidates.keys.toList()) {
        await _abandon(uid);
      }
      _search = null;
      await _audio.invokeMethod('stopCue');
    }
    _emit({'event': 'message', 'message': m});
  }

  void _checkComplete() {
    if (_response != null &&
        !_cancelled.contains(_response) &&
        !_closing &&
        _endingResponse &&
        _remaining.isEmpty) {
      final id = _response!;
      _response = null;
      _endingResponse = false;
      _queue(() async {
        final receipt = await _journal!.complete(id);
        if (_socket?.readyState == WebSocket.open) {
          _socket!.add(jsonEncode(receipt));
        }
      });
      _queue(() async {
        for (final cached
            in await _journal?.cachedPlayback() ?? <Map<String, dynamic>>[]) {
          await _message(cached, restored: true);
        }
        if (_response == null) await _cue('ready');
      });
    }
  }

  Future<void> _abandon(String uid) async {
    final response = _candidates.remove(uid);
    _timeouts.remove(uid)?.cancel();
    if (response == null) return;
    _send({
      'type': 'interruption_abandon',
      'responseId': response,
      'utteranceId': uid,
    });
    if (!_candidates.containsValue(response) &&
        response == _response &&
        _pausedResponse == response) {
      _pausedResponse = null;
      await _audio.invokeMethod('resume');
      _emit({'event': 'diagnostics', 'phase': 'interruption_resume'});
    }
  }

  void _clearCandidates() {
    _pausedResponse = null;
    for (final timer in _timeouts.values) {
      timer.cancel();
    }
    _timeouts.clear();
    _candidates.clear();
  }

  Future<void> _cue(String kind) async {
    final c = Map<String, dynamic>.from(
      _config['voiceCueSettings'] as Map? ?? {},
    );
    final search = kind.startsWith('search');
    if (c['enabled'] == false ||
        c['${search
                ? 'search'
                : kind == 'connected'
                ? 'ready'
                : kind}Enabled'] ==
            false) {
      return;
    }
    final sleep = _config['sleepMode'] == true;
    final profile = search
        ? (kind == 'search-deep' ? 1.7 : 1.35)
        : (kind == 'end' ? (sleep ? 2.3 : 2.7) : (sleep ? 0.65 : 1.0));
    final volume =
        (c[search ? 'searchVolume' : 'volume'] as num?)?.toDouble() ??
        (search ? 0.45 : 0.85);
    await _audio.invokeMethod('cue', {
      'kind': kind,
      'gain': profile * volume * (sleep && search ? 0.631 : 1),
    });
  }

  void _normalizePreferences() {
    _config['interruptionSensitivity'] = VoicePreferences.sensitivity(
      _config['interruptionSensitivity'],
    );
    _config['speechVolume'] = VoicePreferences.volume(_config['speechVolume']);
    _config['autoEndMinutes'] = VoicePreferences.minutes(
      _config['autoEndMinutes'],
    );
  }

  Future<void> _applySpeechVolume() => _audio.invokeMethod<void>(
    'setSpeechVolume',
    {'volume': _config['speechVolume']},
  );

  @override
  Future<void> settings(Map<String, dynamic> config) async {
    _config.addAll(config);
    _normalizePreferences();
    _segmenter?.setSensitivity(_config['interruptionSensitivity']);
    if (_state != 'closed' && !_closing) await _applySpeechVolume();
  }

  @override
  Future<void> preview(String kind, double gain) async {
    if (_state != 'closed') return;
    await _audio.invokeMethod('cue', {'kind': kind, 'gain': gain});
  }

  @override
  Future<void> stop({String reason = 'manual'}) {
    if (_stopping != null) return _stopping!;
    if (_state == 'closed') return Future.value();
    _closing = true;
    _clearCapture();
    _connections.invalidate();
    ++_generation;
    _setState('closing');
    return _stopping = _stop(reason).whenComplete(() => _stopping = null);
  }

  Future<void> _stop(String reason) async {
    // Do not delay native startup cancellation behind disk persistence.
    final audioStopped = _audioControl('stop');
    _timer?.cancel();
    _retry?.cancel();
    _clearCandidates();
    try {
      if (reason != 'fault') {
        try {
          await _deliverySerial;
          await _journal?.end();
          await _send({
            'type': 'session_end',
            'sessionId': _config['sessionId'],
          });
        } catch (_) {
          _emit({'event': 'error', 'message': '通话结束标记无法保存；麦克风仍会关闭'});
        }
      }
      // Persist before closing transport so offline termination is recoverable.
      try {
        if (reason != 'fault') await _saveEnd(reason);
      } catch (_) {
        _emit({'event': 'error', 'message': '结束标记保存失败；麦克风仍会关闭，请恢复连接后重试同步'});
      }
      try {
        await audioStopped;
      } finally {
        await _subscription?.cancel();
        _subscription = null;
        await _socket?.close(WebSocketStatus.normalClosure, 'call ended');
        _socket = null;
      }
    } finally {
      _segmenter?.clear();
      _segmenter = null;
      _vad?.dispose();
      _vad = null;
      _pending = Uint8List(0);
      _remaining.clear();
      _response = null;
      _search = null;
      _closing = false;
      _setState('closed');
      unawaited(_syncEnds());
    }
  }

  Future<void> _saveEnd(String reason) async {
    if (_config['sessionId'] == null) return;
    await _ends.save({
      'origin': _config['origin'],
      'dataIdentity': _config['dataIdentity'],
      'sessionId': _config['sessionId'],
      'cookie': _config['cookie'],
      'reason': reason,
    });
  }

  Future<void> _syncEnds() async {
    if (_disposed) return;
    if (_syncing) {
      _syncAgain = true;
      return;
    }
    _syncing = true;
    final client = http.Client();
    try {
      final failed = await _ends.synchronize(
        current: Map.of(_config),
        client: client,
      );
      if (failed) {
        _emit({'event': 'session_end_sync', 'message': '结束标记已保留，将在重新连接时同步'});
      }
    } catch (_) {
      _emit({'event': 'session_end_sync', 'message': '结束标记已保留，将在重新连接时同步'});
    } finally {
      client.close();
      _syncing = false;
      if (_syncAgain) {
        _syncAgain = false;
        unawaited(_syncEnds());
      }
    }
  }

  @override
  Future<void> dispose() async {
    await stop();
    _disposed = true;
    _audio.setMethodCallHandler(null);
    await _deliverySerial;
    await _journal?.close();
    _journal = null;
    await _events.close();
  }
}
