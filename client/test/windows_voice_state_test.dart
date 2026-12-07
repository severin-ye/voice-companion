import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/voice/connection_epoch.dart';
import 'package:sumoer/voice/pending_session_ends.dart';
import 'package:sumoer/voice/vad.dart';
import 'package:sumoer/voice/windows_call.dart';

class _Vad extends SileroVad {
  @override
  Future<void> initialize() async {}
  @override
  void reset() {}
  @override
  void dispose() {}
}

class _SlowVad extends _Vad {
  final initializing = Completer<void>();
  final frame = Completer<double>();
  bool waitForInit = false;
  int frames = 0;
  @override
  Future<void> initialize() async {
    if (waitForInit) await initializing.future;
  }

  @override
  Future<double> probability(Uint8List pcm) {
    ++frames;
    return frame.future;
  }
}

class _FastVad extends _Vad {
  int frames = 0;
  @override
  Future<double> probability(Uint8List pcm) async {
    frames++;
    return 0;
  }
}

class _SpeakingVad extends _Vad {
  @override
  Future<double> probability(Uint8List pcm) async => .9;
}

class _ControlledVad extends _Vad {
  bool speaking = true;
  @override
  Future<double> probability(Uint8List pcm) async => speaking ? .9 : 0;
}

class _Socket extends Stream<dynamic> implements WebSocket {
  _Socket({this.recoveryVersion});
  final int? recoveryVersion;
  final incoming = StreamController<dynamic>(sync: true);
  final sent = <Map<String, dynamic>>[];
  int _state = WebSocket.open;
  @override
  int get readyState => _state;
  @override
  Duration? pingInterval;
  @override
  void add(dynamic data) {
    final value = jsonDecode(data as String) as Map<String, dynamic>;
    sent.add(value);
    if (value['type'] == 'session_attach') {
      message({
        'type': 'session_attached',
        'sessionId': value['sessionId'],
        'status': 'active',
        'recoveryVersion': recoveryVersion,
      });
    }
  }

  void message(Map<String, dynamic> value) => incoming.add(jsonEncode(value));
  @override
  Future<void> close([int? code, String? reason]) async {
    if (_state == WebSocket.closed) return;
    _state = WebSocket.closed;
    unawaited(incoming.close());
  }

  @override
  StreamSubscription<dynamic> listen(
    void Function(dynamic)? onData, {
    Function? onError,
    void Function()? onDone,
    bool? cancelOnError,
  }) => incoming.stream.listen(
    onData,
    onError: onError,
    onDone: onDone,
    cancelOnError: cancelOnError,
  );
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Directory recoveryDirectory;
  setUp(() {
    recoveryDirectory = Directory.systemTemp.createTempSync(
      'sumoer-voice-test-',
    );
  });
  tearDown(() {
    if (recoveryDirectory.existsSync()) {
      recoveryDirectory.deleteSync(recursive: true);
    }
  });
  const channel = MethodChannel('sumoer/audio');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  const config = {
    'url': 'ws://127.0.0.1:1/api/voice',
    'origin': 'http://127.0.0.1:1',
    'cookie': 'test-only-cookie',
    'voiceCueSettings': {'enabled': false},
  };
  Future<void> native(Map<String, dynamic> value) async {
    final done = Completer<void>();
    messenger.handlePlatformMessage(
      'sumoer/audio',
      const StandardMethodCodec().encodeMethodCall(MethodCall('event', value)),
      (_) => done.complete(),
    );
    await done.future;
  }

  Future<void> until(bool Function() ready) async {
    final deadline = DateTime.now().add(const Duration(seconds: 2));
    while (!ready()) {
      if (DateTime.now().isAfter(deadline)) {
        throw TimeoutException('observable readiness');
      }
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
  }

  test(
    'chaos recovery window pauses capture without ending durable session',
    () async {
      var now = 0;
      final sockets = <_Socket>[];
      final methods = <String>[];
      messenger.setMockMethodCallHandler(channel, (m) async {
        methods.add(m.method);
        return null;
      });
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        nowMilliseconds: () => now,
        createVad: _FastVad.new,
        connect: (_, _) async {
          final s = _Socket(recoveryVersion: 1);
          sockets.add(s);
          return s;
        },
      );
      try {
        await call.start({
          ...config,
          'sessionId': 'pause',
          'recoveryScope': 'test',
          'recoveryWindowSeconds': 30,
        });
        await Future<void>.delayed(const Duration(milliseconds: 40));
        await sockets.first.close();
        await Future<void>.delayed(const Duration(milliseconds: 20));
        now = 31000;
        await Future<void>.delayed(const Duration(milliseconds: 1500));
        final snapshot = await call.attach();
        expect(snapshot['captureSuspended'], true);
        expect(snapshot['pendingRecoverySessionId'], 'pause');
        expect(methods.where((m) => m == 'suspendCapture').length, 1);
        expect(
          sockets.expand((s) => s.sent).any((m) => m['type'] == 'session_end'),
          false,
        );
        expect(methods.where((m) => m == 'start').length, 1);
      } finally {
        await call.dispose();
      }
    },
  );
  test('offline capture is durable and ordered; lost ack and duplicate audio are safe', () async {
    final sockets = <_Socket>[];
    final vad = _ControlledVad();
    var enqueues = 0, starts = 0, stops = 0;
    messenger.setMockMethodCallHandler(channel, (m) async {
      if (m.method == 'enqueue') enqueues++;
      if (m.method == 'start') starts++;
      if (m.method == 'stop') stops++;
      return null;
    });
    final call = WindowsCall(
      recoveryDirectory: recoveryDirectory,
      channel: channel,
      createVad: () => vad,
      connect: (_, _) async {
        final socket = _Socket(recoveryVersion: 1);
        sockets.add(socket);
        return socket;
      },
    );
    try {
      await call.start({
        ...config,
        'sessionId': 'offline',
        'recoveryScope': 'test-scope',
      });
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await sockets.first.close();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await native({'type': 'capture', 'pcm': Uint8List(1024 * 12)});
      await Future<void>.delayed(const Duration(milliseconds: 20));
      vad.speaking = false;
      await native({'type': 'capture', 'pcm': Uint8List(1024 * 24)});
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await native({'type': 'capture', 'pcm': Uint8List(1024 * 18)});
      await Future<void>.delayed(const Duration(milliseconds: 1500));
      expect(sockets.length, 2);
      expect(starts, 1);
      expect(stops, 0);
      final messages = sockets.last.sent
          .where(
            (m) =>
                m['type'] == 'utterance' || m['type'] == 'utterance_finalize',
          )
          .toList();
      expect(messages, isNotEmpty);
      final chunks = messages.where((m) => m['type'] == 'utterance').toList();
      expect(
        chunks.map((m) => m['chunkIndex']),
        List.generate(chunks.length, (i) => i),
      );
      expect(messages.last['chunkCount'], chunks.length);
      final firstId = messages.first['deliveryId'];
      sockets.last.message({'type': 'delivery_ack', 'deliveryId': firstId});
      sockets.last.message({'type': 'delivery_ack', 'deliveryId': firstId});
      final audio = {
        'type': 'audio',
        'eventId': 1,
        'responseId': 'r',
        'sequence': 0,
        'format': 'pcm_s16le',
        'audio': base64Encode(Uint8List(8)),
      };
      sockets.last.message(audio);
      sockets.last.message(audio);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await until(() => enqueues == 1);
      expect(enqueues, 1);
      sockets.last.message({
        'type': 'interrupted',
        'eventId': 2,
        'responseId': 'r',
      });
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await sockets.last.close();
      await Future<void>.delayed(const Duration(milliseconds: 2500));
      expect(sockets.length, 3);
      final attached = sockets.last.sent.first;
      expect(attached['cancelledResponseIds'], contains('r'));
      expect(sockets.last.sent.any((m) => m['deliveryId'] == firstId), false);
      expect(
        sockets.last.sent.any(
          (m) => m['deliveryId'] == messages.last['deliveryId'],
        ),
        true,
      );
    } finally {
      await call.dispose();
    }
  });
  test(
    'speech volume is normalized, restored, and applied before native start',
    () async {
      final methods = <MethodCall>[];
      messenger.setMockMethodCallHandler(channel, (method) async {
        methods.add(method);
        return null;
      });
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        createVad: _FastVad.new,
        connect: (_, _) async => _Socket(),
      );
      try {
        await call.settings({'speechVolume': 2.5});
        expect(methods, isEmpty, reason: 'closed settings stay pending');
        await call.start(config);
        final volume = methods.indexWhere((m) => m.method == 'setSpeechVolume');
        expect(volume, greaterThanOrEqualTo(0));
        expect(
          volume,
          lessThan(methods.indexWhere((m) => m.method == 'start')),
        );
        expect(methods[volume].arguments, {'volume': 2.5});
        expect(((await call.attach())['config'] as Map)['speechVolume'], 2.5);
        await call.settings({'speechVolume': 8});
        expect(methods.last.method, 'setSpeechVolume');
        expect(methods.last.arguments, {'volume': 3.0});
        await call.settings({'speechVolume': double.nan});
        expect(methods.last.arguments, {'volume': 1.0});
        await call.settings({'speechVolume': 0});
        expect(methods.last.arguments, {'volume': 0.0});
        await call.stop();
        await call.start({...config, 'speechVolume': 'invalid'});
        expect(((await call.attach())['config'] as Map)['speechVolume'], 1.0);
        expect(
          methods.where((m) => m.method == 'setSpeechVolume').last.arguments,
          {'volume': 1.0},
        );
      } finally {
        await call.dispose();
      }
    },
  );

  setUp(() => SharedPreferences.setMockInitialValues({}));
  tearDown(() => messenger.setMockMethodCallHandler(channel, null));

  test('voice origin compares default and explicit effective ports', () async {
    messenger.setMockMethodCallHandler(channel, (_) async => null);
    for (final pair in [
      ['https://192.0.2.83', 'wss://192.0.2.83/api/voice'],
      ['https://service.example:443', 'wss://service.example/api/voice'],
      ['https://service.example', 'wss://service.example:443/api/voice'],
      ['http://127.0.0.1', 'ws://127.0.0.1/api/voice'],
      ['http://127.0.0.1:80', 'ws://127.0.0.1/api/voice'],
      ['http://127.0.0.1', 'ws://127.0.0.1:80/api/voice'],
      ['https://service.example:8443', 'wss://service.example:8443/api/voice'],
    ]) {
      var connected = false;
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        createVad: _Vad.new,
        connect: (_, _) async {
          connected = true;
          return _Socket();
        },
      );
      try {
        await call.start({...config, 'origin': pair[0], 'url': pair[1]});
        expect(connected, isTrue, reason: pair.join(' -> '));
      } finally {
        await call.dispose();
      }
    }
  });

  test(
    'voice origin rejects changed port host scheme and insecure remote',
    () async {
      messenger.setMockMethodCallHandler(channel, (_) async => null);
      for (final pair in [
        ['https://service.example', 'wss://service.example:8443/api/voice'],
        ['https://service.example:8443', 'wss://service.example/api/voice'],
        [
          'https://service.example:8443',
          'wss://service.example:8444/api/voice',
        ],
        ['https://service.example', 'wss://other.example/api/voice'],
        ['http://127.0.0.1', 'wss://127.0.0.1/api/voice'],
        ['https://127.0.0.1', 'ws://127.0.0.1/api/voice'],
        ['http://service.example', 'ws://service.example/api/voice'],
        ['https://service.example', 'wss://user@service.example/api/voice'],
        ['https://service.example', 'wss://service.example/api/voice?token=x'],
      ]) {
        var connected = false;
        final call = WindowsCall(
          recoveryDirectory: recoveryDirectory,
          channel: channel,
          createVad: _Vad.new,
          connect: (_, _) async {
            connected = true;
            return _Socket();
          },
        );
        try {
          await expectLater(
            call.start({...config, 'origin': pair[0], 'url': pair[1]}),
            throwsArgumentError,
          );
          expect(connected, isFalse, reason: pair.join(' -> '));
        } finally {
          await call.dispose();
        }
      }
    },
  );

  test(
    'session attach receipt only ends the matching active session',
    () async {
      messenger.setMockMethodCallHandler(channel, (_) async => null);
      final socket = _Socket();
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        createVad: _Vad.new,
        connect: (_, _) async => socket,
      );
      try {
        await call.start({...config, 'sessionId': 'live-attach'});
        socket.message({
          'type': 'session_attached',
          'sessionId': 'old-attach',
          'status': 'ended',
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect((await call.attach())['state'], 'connected');
        socket.message({
          'type': 'session_attached',
          'sessionId': 'live-attach',
          'status': 'attached',
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect((await call.attach())['state'], 'connected');
        socket.message({
          'type': 'session_attached',
          'sessionId': 'live-attach',
          'status': 'ended',
        });
        for (
          var i = 0;
          i < 100 && (await call.attach())['state'] != 'closed';
          i++
        ) {
          await Future<void>.delayed(const Duration(milliseconds: 20));
        }
        expect((await call.attach())['state'], 'closed');
        expect(socket.readyState, WebSocket.closed);
      } finally {
        await call.dispose();
      }
    },
  );

  test(
    'connection cue waits for native startup and plays once across reconnect',
    () async {
      final nativeStart = Completer<void>();
      final sockets = [_Socket(), _Socket()];
      final cues = <String>[];
      var attempts = 0;
      var cueStops = 0;
      messenger.setMockMethodCallHandler(channel, (method) async {
        if (method.method == 'stopCue') cueStops++;
        if (method.method == 'start' && attempts == 1) await nativeStart.future;
        if (method.method == 'cue') {
          cues.add('${(method.arguments as Map)['kind']}');
        }
        return null;
      });
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        createVad: _Vad.new,
        connect: (_, _) async => sockets[attempts++],
      );
      try {
        final starting = call.start({
          ...config,
          'voiceCueSettings': {'enabled': true},
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(cues, isEmpty);
        nativeStart.complete();
        await starting;
        expect(cues, ['connected']);
        final stops = cueStops;
        sockets.first.message({'type': 'status', 'state': 'listening'});
        await Future<void>.delayed(const Duration(milliseconds: 10));
        expect(
          cueStops,
          stops,
          reason: 'listening must not cut the connection cue',
        );
        await sockets.first.close();
        await Future<void>.delayed(const Duration(milliseconds: 2200));
        expect(attempts, 2);
        expect((await call.attach())['state'], 'connected');
        for (final socket in sockets) {
          expect(
            socket.sent.where((m) => m['type'] == 'session_attach'),
            hasLength(1),
            reason: 'Every adopted connection must register the ongoing session before speech',
          );
        }
        expect(
          sockets.last.sent.where((m) => m['type'] == 'greeting'),
          isEmpty,
        );
        expect(cues, [
          'connected',
        ], reason: 'background recovery must stay quiet');
      } finally {
        await call.dispose();
      }
    },
  );

  test('reply cue waits for hardware completion and shares the existing ready switch', () async {
    final socket = _Socket();
    final cues = <Map>[];
    messenger.setMockMethodCallHandler(channel, (method) async {
      if (method.method == 'cue') cues.add(method.arguments as Map);
      return null;
    });
    final call = WindowsCall(
      recoveryDirectory: recoveryDirectory,
      channel: channel,
      createVad: _Vad.new,
      connect: (_, _) async => socket,
    );
    try {
      await call.start({
        ...config,
        'voiceCueSettings': {'enabled': true, 'volume': .5},
      });
      expect(cues.single['kind'], 'connected');
      cues.clear();
      socket.message({
        'type': 'audio',
        'responseId': 'cue-reply',
        'sequence': 0,
        'format': 'pcm_s16le',
        'audio': base64Encode(Uint8List(8)),
      });
      socket.message({'type': 'response_end', 'responseId': 'cue-reply'});
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(
        cues,
        isEmpty,
        reason: 'network completion is not audible completion',
      );
      await native({
        'type': 'progress',
        'responseId': 'cue-reply',
        'sequence': 0,
        'playedBytes': 8,
        'complete': true,
      });
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await until(() => cues.isNotEmpty);
      expect(cues.single['kind'], 'ready');
      expect(
        cues.single['gain'],
        .5,
        reason: 'new assets must not inherit the old boost',
      );
    } finally {
      await call.dispose();
    }
    cues.clear();
    final muted = WindowsCall(
      recoveryDirectory: recoveryDirectory,
      channel: channel,
      createVad: _Vad.new,
      connect: (_, _) async => _Socket(),
    );
    try {
      await muted.start({
        ...config,
        'voiceCueSettings': {'enabled': true, 'readyEnabled': false},
      });
      expect(cues, isEmpty);
    } finally {
      await muted.dispose();
    }
  });

  test('search planning is silent; actual search sounds and cancellation stops it despite a late completion', () async {
    final socket = _Socket();
    final cues = <String>[];
    var cueStops = 0;
    messenger.setMockMethodCallHandler(channel, (method) async {
      if (method.method == 'cue') {
        cues.add('${(method.arguments as Map)['kind']}');
      }
      if (method.method == 'stopCue') cueStops++;
      return null;
    });
    final call = WindowsCall(
      recoveryDirectory: recoveryDirectory,
      channel: channel,
      createVad: _Vad.new,
      connect: (_, _) async => socket,
    );
    try {
      await call.start({
        ...config,
        'voiceCueSettings': {'enabled': true},
      });
      cues.clear(); // Connection cue is independent of search activity.
      socket.message({
        'type': 'status',
        'stage': 'search_plan',
        'responseId': 'search-reply',
      });
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(cues, isEmpty, reason: 'a promise is not a running tool');
      socket.message({
        'type': 'status',
        'stage': 'search_quick',
        'responseId': 'search-reply',
      });
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(cues, ['search-quick']);
      socket.message({'type': 'interrupted', 'responseId': 'search-reply'});
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(cueStops, 1);
      socket.message({
        'type': 'status',
        'stage': 'search_read',
        'responseId': 'search-reply',
      });
      socket.message({
        'type': 'status',
        'stage': 'search_complete',
        'responseId': 'search-reply',
      });
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(cues, [
        'search-quick',
      ], reason: 'cancelled tool events cannot restart sound');
      expect(cueStops, 1);
    } finally {
      await call.dispose();
    }
  });

  test('fresh hardware audio batches are drained without confusing byte capacity with wall-clock delay', () async {
    final vad = _FastVad();
    messenger.setMockMethodCallHandler(channel, (_) async => null);
    final call = WindowsCall(
      recoveryDirectory: recoveryDirectory,
      channel: channel,
      createVad: () => vad,
      connect: (_, _) async => _Socket(),
    );
    try {
      await call.start(config);
      await native({'type': 'capture', 'pcm': Uint8List(1024 * 20)});
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect((await call.attach())['state'], 'connected');
      expect(vad.frames, 20);
    } finally {
      await call.dispose();
    }
  });

  test(
    'late successful handshake is closed after the connection deadline',
    () async {
      final handshake = Completer<WebSocket>();
      final socket = _Socket();
      messenger.setMockMethodCallHandler(channel, (_) async => null);
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        createVad: _Vad.new,
        connect: (_, _) => handshake.future,
      );
      try {
        await call.start(config);
        expect((await call.attach())['state'], 'connecting');
        handshake.complete(socket);
        await Future<void>.delayed(const Duration(milliseconds: 10));
        expect(socket.readyState, WebSocket.closed);
      } finally {
        await call.dispose();
      }
    },
    timeout: const Timeout(Duration(seconds: 20)),
  );

  test('native startup cancellation dispatches immediately and stale completion cannot stop redial', () async {
    final firstNativeStart = Completer<void>();
    var starts = 0, stops = 0;
    messenger.setMockMethodCallHandler(channel, (method) async {
      if (method.method == 'start' && ++starts == 1) {
        await firstNativeStart.future;
      }
      if (method.method == 'stop') ++stops;
      return null;
    });
    final call = WindowsCall(
      recoveryDirectory: recoveryDirectory,
      channel: channel,
      createVad: _Vad.new,
      connect: (_, _) async => _Socket(),
    );
    final first = call.start(config);
    await until(() => starts == 1);
    expect(starts, 1);
    await call.stop().timeout(const Duration(milliseconds: 250));
    expect(
      stops,
      1,
      reason: 'stop reaches native cancellation while startup waits',
    );
    await call.start(config);
    firstNativeStart.complete();
    await first;
    expect(
      stops,
      1,
      reason: 'old completion cannot stop replacement microphone',
    );
    expect((await call.attach())['state'], 'connected');
    await call.dispose();
  });

  test('hangup during initialization cannot open late microphone after rapid redial', () async {
    final slow = _SlowVad()..waitForInit = true;
    var created = 0, starts = 0;
    messenger.setMockMethodCallHandler(channel, (method) async {
      if (method.method == 'start') starts++;
      return null;
    });
    final call = WindowsCall(
      recoveryDirectory: recoveryDirectory,
      channel: channel,
      createVad: () => created++ == 0 ? slow : _Vad(),
      connect: (_, _) async => _Socket(),
    );
    final first = call.start(config);
    await until(() => created == 1);
    await call.stop();
    await call.start(config);
    slow.initializing.complete();
    await first;
    expect(starts, 1);
    expect((await call.attach())['state'], 'connected');
    await call.dispose();
  });

  test('slow inference is bounded and late result cannot affect stopped or replacement call', () async {
    final slow = _SlowVad();
    var created = 0, nativeStarts = 0, speechStarts = 0;
    messenger.setMockMethodCallHandler(channel, (method) async {
      if (method.method == 'start') nativeStarts++;
      if (method.method == 'stopCue') speechStarts++;
      return null;
    });
    final call = WindowsCall(
      recoveryDirectory: recoveryDirectory,
      channel: channel,
      createVad: () => created++ == 0 ? slow : _Vad(),
      connect: (_, _) async => _Socket(),
    );
    final events = <Map<String, dynamic>>[];
    final subscription = call.events.listen(events.add);
    await call.start(config);
    for (var i = 0; i < 33; i++) {
      await native({'type': 'capture', 'pcm': Uint8List(1024)});
    }
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(slow.frames, 1, reason: 'only one inference can be in flight');
    expect((await call.attach())['state'], 'closed');
    expect(events.any((v) => v['phase'] == 'capture_overflow'), isTrue);
    await call.start(config);
    slow.frame.complete(1);
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(nativeStarts, 2);
    expect(speechStarts, 0, reason: 'old speech evidence is discarded');
    expect((await call.attach())['state'], 'connected');
    await call.dispose();
    await subscription.cancel();
  });

  test(
    'pending end acknowledgement preserves a session saved during HTTP',
    () async {
      String? stored;
      final queue = PendingSessionEnds(
        read: () async => stored,
        write: (v) async => stored = v,
      );
      await queue.save({
        'origin': 'https://service',
        'sessionId': 'A',
        'reason': 'manual',
      });
      final sent = (await queue.snapshot()).single;
      // HTTP is in flight here; stop() persists the next session independently.
      await queue.save({
        'origin': 'https://service',
        'sessionId': 'B',
        'reason': 'manual',
      });
      await queue.acknowledge(sent);
      expect((await queue.snapshot()).map((v) => v['sessionId']), ['B']);
    },
  );

  test('pending end acknowledgement cannot erase a newer revision of the same session', () async {
    String? stored;
    final queue = PendingSessionEnds(
      read: () async => stored,
      write: (v) async => stored = v,
    );
    const item = {
      'origin': 'https://service',
      'sessionId': 'A',
      'reason': 'manual',
    };
    await queue.save(item);
    final sent = (await queue.snapshot()).single;
    await queue.save(item);
    await queue.acknowledge(sent);
    final remaining = (await queue.snapshot()).single;
    expect(remaining['sessionId'], 'A');
    expect(remaining['_queueRevision'], isNot(sent['_queueRevision']));
  });

  test(
    'storage mutations serialize and a failed write releases the queue',
    () async {
      String? stored;
      var fail = true;
      final queue = PendingSessionEnds(
        read: () async => stored,
        write: (v) async {
          await Future<void>.delayed(Duration.zero);
          if (fail) {
            fail = false;
            throw StateError('disk full');
          }
          stored = v;
        },
      );
      await expectLater(
        queue.save({'origin': 'https://service', 'sessionId': 'lost'}),
        throwsStateError,
      );
      await Future.wait([
        queue.save({'origin': 'https://service', 'sessionId': 'A'}),
        queue.save({'origin': 'https://service', 'sessionId': 'B'}),
      ]);
      expect((await queue.snapshot()).map((v) => v['sessionId']), ['A', 'B']);
    },
  );

  test('connection close is idempotent and stale callbacks cannot invalidate a replacement', () {
    final epochs = ConnectionEpoch<Object>();
    final a = Object(), b = Object();
    final first = epochs.adopt(a);
    expect(epochs.disconnect(a, first), isTrue);
    expect(epochs.disconnect(a, first), isFalse);
    final second = epochs.adopt(b);
    expect(epochs.disconnect(a, first), isFalse);
    expect(epochs.matches(b, second), isTrue);
  });

  test(
    'retry keeps capture running and a second disconnect returns to connecting',
    () async {
      final sockets = <_Socket>[];
      final retryStart = Completer<void>();
      var starts = 0, stops = 0;
      messenger.setMockMethodCallHandler(channel, (call) async {
        if (call.method == 'start' && ++starts == 2) await retryStart.future;
        if (call.method == 'stop') ++stops;
        return null;
      });
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        createVad: _Vad.new,
        connect: (_, _) async {
          final socket = _Socket();
          sockets.add(socket);
          return socket;
        },
      );
      await call.start(config);
      expect((await call.attach())['state'], 'connected');
      await sockets.first.close();
      await Future<void>.delayed(const Duration(milliseconds: 2100));
      expect(sockets.length, 2);
      expect(starts, 1);
      await sockets.last.close();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      retryStart.complete();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect((await call.attach())['state'], 'connecting');
      expect(stops, 0);
      await call.dispose();
      await Future<void>.delayed(Duration.zero);
    },
    timeout: const Timeout(Duration(seconds: 20)),
  );

  test(
    'final cancellation receipt cannot send playback_complete or ready cue',
    () async {
      final socket = _Socket();
      var readyCues = 0;
      messenger.setMockMethodCallHandler(channel, (call) async {
        if (call.method == 'cancel') {
          await native({
            'type': 'progress',
            'responseId': 'reply',
            'sequence': 0,
            'playedBytes': 8,
            'complete': true,
          });
        }
        if (call.method == 'cue' &&
            (call.arguments as Map)['kind'] == 'ready') {
          ++readyCues;
        }
        return null;
      });
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        createVad: _Vad.new,
        connect: (_, _) async => socket,
      );
      await call.start({
        ...config,
        'voiceCueSettings': {'enabled': true},
      });
      socket.message({
        'type': 'audio',
        'responseId': 'reply',
        'sequence': 0,
        'format': 'pcm_s16le',
        'audio': base64Encode(Uint8List(8)),
      });
      socket.message({'type': 'response_end', 'responseId': 'reply'});
      await Future<void>.delayed(const Duration(milliseconds: 20));
      socket.message({'type': 'interrupted', 'responseId': 'reply'});
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await until(
        () => socket.sent.any((v) => v['type'] == 'playback_progress'),
      );
      expect(
        socket.sent.where((v) => v['type'] == 'playback_progress'),
        hasLength(1),
      );
      expect(
        socket.sent.where((v) => v['type'] == 'playback_complete'),
        isEmpty,
      );
      expect(readyCues, 0);
      await call.dispose();
      await Future<void>.delayed(Duration.zero);
    },
    timeout: const Timeout(Duration(seconds: 20)),
  );
  test('continuous barge-in keeps old audio paused through capture and delayed recognition', () async {
    final socket = _Socket(), vad = _ControlledVad();
    final methods = <String>[];
    messenger.setMockMethodCallHandler(channel, (method) async {
      methods.add(method.method);
      return null;
    });
    final call = WindowsCall(
      recoveryDirectory: recoveryDirectory,
      channel: channel,
      createVad: () => vad,
      connect: (_, _) async => socket,
    );
    try {
      await call.start({...config, 'sessionId': 'barge'});
      socket.message({
        'type': 'audio',
        'responseId': 'old',
        'sequence': 0,
        'format': 'pcm_s16le',
        'audio': base64Encode(Uint8List(8)),
      });
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await native({
        'type': 'progress',
        'responseId': 'old',
        'sequence': 0,
        'playedBytes': 2,
        'complete': false,
      });
      final original = BytesBuilder();
      for (var i = 0; i < 100; i++) {
        final frame = Uint8List(1024)..fillRange(0, 1024, i);
        original.add(frame);
        await native({'type': 'capture', 'pcm': frame});
        await Future<void>.delayed(const Duration(milliseconds: 32));
      }
      expect(methods.where((x) => x == 'pause'), hasLength(1));
      expect(
        methods.where((x) => x == 'resume'),
        isEmpty,
        reason: 'user is still capturing; streaming fragments must not resume old playback',
      );
      expect(socket.sent.where((m) => m['type'] == 'utterance'), isNotEmpty);
      expect(
        socket.sent.where((m) => m['type'] == 'utterance_finalize'),
        isEmpty,
      );
      vad.speaking = false;
      await native({'type': 'capture', 'pcm': Uint8List(1024 * 24)});
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await native({'type': 'capture', 'pcm': Uint8List(1024 * 16)});
      await until(
        () => socket.sent.any((m) => m['type'] == 'utterance_finalize'),
      );
      final fragments = socket.sent
          .where((m) => m['type'] == 'utterance')
          .toList();
      expect(fragments.length, greaterThan(1));
      expect(fragments.map((m) => m['utteranceId']).toSet(), {'barge:1'});
      expect(fragments.first['append'], isFalse);
      expect(fragments.skip(1).every((m) => m['append'] == true), isTrue);
      expect(
        fragments
            .expand((m) => base64Decode(m['audio'] as String))
            .take(102400),
        original.takeBytes(),
      );
      expect(socket.sent.any((m) => m['type'] == 'utterance_finalize'), isTrue);
      await Future<void>.delayed(const Duration(milliseconds: 2600));
      expect(
        methods.where((x) => x == 'resume'),
        isEmpty,
        reason: 'ASR still owns the finalized candidate within its existing 10-second budget',
      );
      socket.message({
        'type': 'interruption_result',
        'responseId': 'old',
        'utteranceId': 'barge:1',
        'confirmed': true,
        'reason': 'speech',
      });
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(methods.where((x) => x == 'cancel'), hasLength(1));
      expect(
        socket.sent.any(
          (m) =>
              m['type'] == 'interruption_commit' &&
              m['utteranceId'] == 'barge:1',
        ),
        isTrue,
      );
    } finally {
      await call.dispose();
    }
  }, timeout: const Timeout(Duration(seconds: 20)));

  test(
    'finalized candidate releases playback after the recognition budget',
    () async {
      final socket = _Socket(), vad = _ControlledVad();
      final methods = <String>[];
      messenger.setMockMethodCallHandler(channel, (method) async {
        methods.add(method.method);
        return null;
      });
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        createVad: () => vad,
        connect: (_, _) async => socket,
      );
      try {
        await call.start(config);
        socket.message({
          'type': 'audio',
          'responseId': 'reply',
          'sequence': 0,
          'format': 'pcm_s16le',
          'audio': base64Encode(Uint8List(8)),
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        await native({
          'type': 'progress',
          'responseId': 'reply',
          'sequence': 0,
          'playedBytes': 2,
          'complete': false,
        });
        await native({'type': 'capture', 'pcm': Uint8List(1024 * 6)});
        await Future<void>.delayed(const Duration(milliseconds: 30));
        vad.speaking = false;
        await native({'type': 'capture', 'pcm': Uint8List(1024 * 24)});
        await Future<void>.delayed(const Duration(milliseconds: 20));
        await native({'type': 'capture', 'pcm': Uint8List(1024 * 16)});
        await Future<void>.delayed(const Duration(milliseconds: 30));
        await until(
          () => socket.sent.any((m) => m['type'] == 'utterance_finalize'),
        );
        expect(
          socket.sent.where((m) => m['type'] == 'utterance_finalize'),
          hasLength(1),
        );
        expect(methods.where((m) => m == 'resume'), isEmpty);
        await Future<void>.delayed(const Duration(milliseconds: 10100));
        expect(methods.where((m) => m == 'resume'), hasLength(1));
        expect(
          socket.sent.where((m) => m['type'] == 'interruption_abandon'),
          hasLength(1),
        );
        socket.message({
          'type': 'interruption_result',
          'responseId': 'reply',
          'utteranceId': 'null:1',
          'confirmed': true,
          'reason': 'speech',
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(
          methods.where((m) => m == 'cancel'),
          isEmpty,
          reason: 'expired recognition cannot cancel current playback',
        );
      } finally {
        await call.dispose();
      }
    },
    timeout: const Timeout(Duration(seconds: 20)),
  );

  test(
    'overlapping candidates hold playback until all pending speech is rejected',
    () async {
      final socket = _Socket(), vad = _ControlledVad();
      final methods = <String>[];
      messenger.setMockMethodCallHandler(channel, (method) async {
        methods.add(method.method);
        return null;
      });
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        createVad: () => vad,
        connect: (_, _) async => socket,
      );
      try {
        await call.start(config);
        socket.message({
          'type': 'audio',
          'responseId': 'reply',
          'sequence': 0,
          'format': 'pcm_s16le',
          'audio': base64Encode(Uint8List(8)),
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        await native({
          'type': 'progress',
          'responseId': 'reply',
          'sequence': 0,
          'playedBytes': 2,
          'complete': false,
        });
        await native({'type': 'capture', 'pcm': Uint8List(1024 * 6)});
        await Future<void>.delayed(const Duration(milliseconds: 30));
        vad.speaking = false;
        await native({'type': 'capture', 'pcm': Uint8List(1024 * 24)});
        await Future<void>.delayed(const Duration(milliseconds: 20));
        await native({'type': 'capture', 'pcm': Uint8List(1024 * 16)});
        await Future<void>.delayed(const Duration(milliseconds: 1500));
        vad.speaking = true;
        await native({'type': 'capture', 'pcm': Uint8List(1024 * 6)});
        await Future<void>.delayed(const Duration(milliseconds: 1100));
        expect(methods.where((x) => x == 'pause'), hasLength(2));
        expect(
          methods.where((x) => x == 'resume'),
          isEmpty,
          reason: 'pending speech keeps the old playback paused',
        );
        socket.message({
          'type': 'interruption_result',
          'responseId': 'reply',
          'utteranceId': 'null:2',
          'confirmed': false,
          'reason': 'no_speech',
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(methods.where((x) => x == 'resume'), isEmpty);
        socket.message({
          'type': 'interruption_result',
          'responseId': 'reply',
          'utteranceId': 'null:1',
          'confirmed': false,
          'reason': 'recognition_failed',
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(methods.where((x) => x == 'resume'), hasLength(1));
      } finally {
        await call.dispose();
      }
    },
  );

  test(
    'late confirmation for a completed reply leaves newer playback intact',
    () async {
      final socket = _Socket();
      final methods = <String>[];
      messenger.setMockMethodCallHandler(channel, (method) async {
        methods.add(method.method);
        return null;
      });
      final call = WindowsCall(
        recoveryDirectory: recoveryDirectory,
        channel: channel,
        createVad: _SpeakingVad.new,
        connect: (_, _) async => socket,
      );
      try {
        await call.start(config);
        socket.message({
          'type': 'audio',
          'responseId': 'old',
          'sequence': 0,
          'format': 'pcm_s16le',
          'audio': base64Encode(Uint8List(8)),
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        await native({
          'type': 'progress',
          'responseId': 'old',
          'sequence': 0,
          'playedBytes': 2,
          'complete': false,
        });
        await native({'type': 'capture', 'pcm': Uint8List(1024 * 6)});
        await Future<void>.delayed(const Duration(milliseconds: 30));
        socket.message({'type': 'response_end', 'responseId': 'old'});
        await native({
          'type': 'progress',
          'responseId': 'old',
          'sequence': 0,
          'playedBytes': 8,
          'complete': true,
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        socket.message({
          'type': 'audio',
          'responseId': 'new',
          'sequence': 0,
          'format': 'pcm_s16le',
          'audio': base64Encode(Uint8List(8)),
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        socket.message({
          'type': 'interruption_result',
          'responseId': 'old',
          'utteranceId': 'null:1',
          'confirmed': true,
          'reason': 'speech',
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(methods.where((x) => x == 'cancel'), isEmpty);
        expect(
          socket.sent.where((m) => m['type'] == 'interruption_commit'),
          isEmpty,
        );
        socket.message({'type': 'response_end', 'responseId': 'new'});
        await native({
          'type': 'progress',
          'responseId': 'new',
          'sequence': 0,
          'playedBytes': 8,
          'complete': true,
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(
          socket.sent.where(
            (m) => m['type'] == 'playback_complete' && m['responseId'] == 'new',
          ),
          hasLength(1),
        );
      } finally {
        await call.dispose();
      }
    },
  );

  for (final confirmed in [false, true]) {
    test(
      'active capture stays paused; confirmed=$confirmed cannot resume cancelled reply',
      () async {
        final socket = _Socket();
        final methods = <String>[];
        messenger.setMockMethodCallHandler(channel, (method) async {
          methods.add(method.method);
          return null;
        });
        final call = WindowsCall(
          recoveryDirectory: recoveryDirectory,
          channel: channel,
          createVad: _SpeakingVad.new,
          connect: (_, _) async => socket,
        );
        await call.start({
          ...config,
          'interruptionSensitivity': 'balanced',
          'autoEndMinutes': 18,
        });
        expect(((await call.attach())['config'] as Map)['autoEndMinutes'], 18);
        socket.message({
          'type': 'audio',
          'responseId': 'reply',
          'sequence': 0,
          'format': 'pcm_s16le',
          'audio': base64Encode(Uint8List(8)),
        });
        await Future<void>.delayed(const Duration(milliseconds: 20));
        await native({
          'type': 'progress',
          'responseId': 'reply',
          'sequence': 0,
          'playedBytes': 2,
          'complete': false,
        });
        await native({'type': 'capture', 'pcm': Uint8List(1024 * 9)});
        await Future<void>.delayed(const Duration(milliseconds: 30));
        await until(() => methods.contains('pause'));
        expect(methods.where((x) => x == 'pause'), hasLength(1));
        if (confirmed) {
          socket.message({
            'type': 'interruption_result',
            'responseId': 'reply',
            'utteranceId': 'null:1',
            'confirmed': true,
            'reason': 'speech',
          });
          await Future<void>.delayed(const Duration(milliseconds: 20));
          await until(() => methods.contains('cancel'));
          expect(methods.where((x) => x == 'cancel'), hasLength(1));
        }
        await Future<void>.delayed(const Duration(milliseconds: 2600));
        expect(methods.where((x) => x == 'resume'), isEmpty);
        if (!confirmed) {
          // Delayed confirmation cancels the old reply without resuming it.
          socket.message({
            'type': 'interruption_result',
            'responseId': 'reply',
            'utteranceId': 'null:1',
            'confirmed': true,
            'reason': 'speech',
          });
          await Future<void>.delayed(const Duration(milliseconds: 20));
          await until(() => methods.contains('cancel'));
          expect(methods.where((x) => x == 'cancel'), hasLength(1));
        }
        await call.dispose();
      },
    );
  }
  test('actual Windows idle timer uses final ASR only and a duration update keeps elapsed silence', () async {
    var now = 1000000;
    final socket = _Socket();
    messenger.setMockMethodCallHandler(channel, (_) async => null);
    final call = WindowsCall(
      recoveryDirectory: recoveryDirectory,
      channel: channel,
      createVad: _FastVad.new,
      connect: (_, _) async => socket,
      nowMilliseconds: () => now,
    );
    await call.start({...config, 'autoEnd': false, 'autoEndMinutes': 1});
    now += 60000;
    await Future<void>.delayed(const Duration(milliseconds: 1100));
    expect(
      (await call.attach())['state'],
      'connected',
      reason: 'disabled autoEnd supports long calls',
    );
    socket.message({'type': 'transcript', 'role': 'user', 'final': true});
    await Future<void>.delayed(const Duration(milliseconds: 20));
    await call.settings({'autoEnd': true, 'autoEndMinutes': 2});
    now += 59999;
    socket.message({'type': 'transcript', 'role': 'assistant', 'final': true});
    socket.message({'type': 'transcript', 'role': 'user', 'final': false});
    await native({'type': 'capture', 'pcm': Uint8List(1024)});
    await Future<void>.delayed(const Duration(milliseconds: 1100));
    expect((await call.attach())['state'], 'connected');
    await call.settings({'autoEndMinutes': 1});
    await Future<void>.delayed(const Duration(milliseconds: 1100));
    expect(
      (await call.attach())['state'],
      'connected',
      reason: 'one millisecond before threshold',
    );
    now++;
    await Future<void>.delayed(const Duration(milliseconds: 1100));
    expect(
      (await call.attach())['state'],
      'closed',
      reason: 'exact final-ASR boundary survives live changes; noise and assistant never reset it',
    );
    await call.dispose();
  });
}
