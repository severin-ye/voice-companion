import 'dart:async';
import 'dart:isolate';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:onnxruntime/onnxruntime.dart';

class _SileroEngine {
  OrtSession? _session;
  Float32List _state = Float32List(256), _context = Float32List(64);
  _SileroEngine(Uint8List bytes) {
    OrtEnv.instance.init(level: OrtLoggingLevel.error);
    final options = OrtSessionOptions()
      ..setIntraOpNumThreads(1)
      ..setInterOpNumThreads(1);
    try {
      _session = OrtSession.fromBuffer(bytes, options);
    } finally {
      options.release();
    }
  }

  double probability(Uint8List pcm) {
    final input = Float32List(576)..setRange(0, 64, _context);
    final data = ByteData.sublistView(pcm);
    for (var i = 0; i < 512; i++) {
      input[i + 64] = data.getInt16(i * 2, Endian.little) / 32768;
    }
    final x = OrtValueTensor.createTensorWithDataList(input, [1, 576]);
    final s = OrtValueTensor.createTensorWithDataList(_state, [2, 1, 128]);
    final sr = OrtValueTensor.createTensorWithDataList(
      Int64List.fromList([16000]),
      [1],
    );
    final options = OrtRunOptions();
    List<OrtValue?> result = [];
    try {
      result = _session!.run(
        options,
        {'input': x, 'state': s, 'sr': sr},
        ['output', 'stateN'],
      );
      final probability =
          ((((result[0]!.value as List).first) as List).first as num)
              .toDouble();
      final state = result[1]!.value as List;
      _state = Float32List.fromList([
        for (final a in state)
          for (final b in a as List)
            for (final v in b as List) (v as num).toDouble(),
      ]);
      _context = Float32List.fromList(input.sublist(512));
      if (!probability.isFinite || probability < 0 || probability > 1) {
        throw StateError('本地人声检测结果无效');
      }
      return probability;
    } finally {
      for (final output in result) {
        output?.release();
      }
      x.release();
      s.release();
      sr.release();
      options.release();
    }
  }

  void reset() {
    _state = Float32List(256);
    _context = Float32List(64);
  }

  void dispose() {
    _session?.release();
    _session = null;
    reset();
    OrtEnv.instance.release();
  }
}

// One long-lived isolate owns every ONNX pointer and recurrent state. No FFI
// construction, inference, or release runs on the Flutter event loop.
class SileroVad {
  bool _disposed = false, _busy = false;
  ReceivePort? _responses;
  SendPort? _commands;
  Future<void>? _initializing;
  Completer<double>? _inference;

  Future<void> initialize() => _initializing ??= _initialize();
  Future<void> _initialize() async {
    final bytes = await rootBundle.load('assets/voice-vad/silero_vad_v6.onnx');
    if (_disposed) return;
    final responses = ReceivePort();
    _responses = responses;
    final ready = Completer<void>();
    responses.listen((dynamic raw) {
      final message = raw as List;
      if (message[0] == 'ready') {
        _commands = message[1] as SendPort;
        if (_disposed) _commands!.send(['close']);
        if (!ready.isCompleted) ready.complete();
      } else if (message[0] == 'result') {
        final pending = _inference;
        _inference = null;
        _busy = false;
        if (pending != null && !pending.isCompleted) {
          pending.complete((message[1] as num).toDouble());
        }
      } else if (message[0] == 'closed') {
        responses.close();
      } else if (message[0] == 'error') {
        final error = StateError('本地人声检测失败: ${message[1]}');
        if (!ready.isCompleted) ready.completeError(error);
        final pending = _inference;
        _inference = null;
        _busy = false;
        if (pending != null && !pending.isCompleted) {
          pending.completeError(error);
        }
        responses.close();
      }
    });
    await Isolate.spawn(_sileroWorker, [
      responses.sendPort,
      bytes.buffer.asUint8List(bytes.offsetInBytes, bytes.lengthInBytes),
    ]);
    await ready.future;
  }

  Future<double> probability(Uint8List pcm) {
    if (_disposed || _commands == null) throw StateError('人声检测尚未就绪');
    if (_busy) throw StateError('人声检测队列已满');
    if (pcm.length != 1024) throw ArgumentError('需要 512 个 PCM16 样本');
    _busy = true;
    final result = _inference = Completer<double>();
    _commands!.send(['frame', pcm]);
    return result.future;
  }

  void reset() {
    if (!_disposed) _commands?.send(['reset']);
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _commands?.send(['close']);
    // Settle a caller immediately; late worker results never affect a new call.
    final pending = _inference;
    _inference = null;
    _busy = false;
    if (pending != null && !pending.isCompleted) {
      pending.completeError(StateError('人声检测已关闭'));
    }
    if (_initializing == null) _responses?.close();
  }
}

void _sileroWorker(List<dynamic> arguments) async {
  final reply = arguments[0] as SendPort;
  final commands = ReceivePort();
  _SileroEngine? engine;
  try {
    engine = _SileroEngine(arguments[1] as Uint8List);
    reply.send(['ready', commands.sendPort]);
    await for (final raw in commands) {
      final message = raw as List;
      if (message[0] == 'close') break;
      if (message[0] == 'reset') {
        engine.reset();
      } else if (message[0] == 'frame') {
        reply.send(['result', engine.probability(message[1] as Uint8List)]);
      }
    }
  } catch (error) {
    reply.send(['error', error.toString()]);
  } finally {
    engine?.dispose();
    commands.close();
    reply.send(['closed']);
  }
}
