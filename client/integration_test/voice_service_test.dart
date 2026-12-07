import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/voice/windows_call.dart';

// Only capture is a licensed fixture. The real bridge handles output/clock
// receipts; real WindowsCall, Silero, Node, ASR, DeepSeek and TTS stay in use.
class _FixtureCapture extends MethodChannel {
  _FixtureCapture() : super('sumoer/fixture-capture');
  static const native = MethodChannel('sumoer/audio');
  Future<dynamic> Function(MethodCall)? handler;
  int enqueued = 0, progress = 0, cancels = 0, ready = 0;
  @override
  void setMethodCallHandler(Future<dynamic> Function(MethodCall)? next) {
    handler = next;
    native.setMethodCallHandler(
      next == null
          ? null
          : (call) async {
              if ((call.arguments as Map)['type'] == 'progress') progress++;
              return next(call);
            },
    );
  }

  @override
  Future<T?> invokeMethod<T>(String method, [dynamic arguments]) async {
    if (method == 'start') {
      await native.invokeMethod('cue', {'kind': 'ready', 'gain': 0.0});
      await native.invokeMethod('stopCue');
      return null;
    }
    if (method == 'enqueue') enqueued++;
    if (method == 'cancel') cancels++;
    if (method == 'cue' && (arguments as Map)['kind'] == 'ready') ready++;
    return native.invokeMethod<T>(method, arguments);
  }

  Future<void> frame(Uint8List pcm) async {
    await handler?.call(MethodCall('event', {'type': 'capture', 'pcm': pcm}));
  }
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets(
    'real cloud turn and confirmed interruption with real native playback receipts',
    (tester) async {
      const probe = String.fromEnvironment('SUMOER_PROBE_USER_DATA');
      const fixture = String.fromEnvironment('SUMOER_HUMAN_FIXTURE');
      const receipt = String.fromEnvironment('SUMOER_VOICE_RECEIPT');
      expect(probe, contains('/.runtime/'));
      expect(receipt, contains('/.runtime/'));
      final audio = _FixtureCapture();
      final voice = WindowsCall(channel: audio);
      final model = AppController(voice: voice);
      final errors = <String>[];
      var userTranscripts = 0, confirmed = 0, responseEnds = 0;
      final subscription = voice.events.listen((event) {
        if (event['event'] == 'error') errors.add('${event['message']}');
        if (event['event'] == 'message') {
          final m = event['message'] as Map;
          if (m['type'] == 'error') {
            errors.add('${m['code'] ?? 'service_error'}');
          }
          if (m['type'] == 'transcript' &&
              m['role'] == 'user' &&
              m['final'] == true) {
            userTranscripts++;
          }
          if (m['type'] == 'interruption_result' && m['confirmed'] == true) {
            confirmed++;
          }
          if (m['type'] == 'response_end') responseEnds++;
        }
      });
      Future<void> until(bool Function() condition, int seconds) async {
        final deadline = DateTime.now().add(Duration(seconds: seconds));
        while (!condition() &&
            DateTime.now().isBefore(deadline) &&
            errors.isEmpty) {
          await Future<void>.delayed(const Duration(milliseconds: 100));
        }
        expect(errors, isEmpty);
        expect(condition(), isTrue, reason: 'Expected voice stage timed out');
      }

      try {
        await model.initialize(args: ['--sumoer-user-data-dir=$probe']);
        expect(model.connected, isTrue);
        model.autoEnd = false;
        await model.startCall();
        await until(() => audio.progress > 0, 60);
        final wav = await File(fixture).readAsBytes();
        final header = ByteData.sublistView(wav);
        var offset = 12, length = 0;
        while (offset + 8 < wav.length) {
          final size = header.getUint32(offset + 4, Endian.little);
          if (ascii.decode(wav.sublist(offset, offset + 4)) == 'data') {
            length = size;
            offset += 8;
            break;
          }
          offset += 8 + size + (size & 1);
        }
        expect(length, greaterThan(16000));
        for (var at = offset; at + 1024 <= offset + length; at += 1024) {
          await audio.frame(Uint8List.fromList(wav.sublist(at, at + 1024)));
          await Future<void>.delayed(const Duration(milliseconds: 32));
        }
        for (var i = 0; i < 65; i++) {
          await audio.frame(Uint8List(1024));
          await Future<void>.delayed(const Duration(milliseconds: 32));
        }
        await until(() => userTranscripts > 0, 60);
        await until(() => audio.ready > 0 && responseEnds > 0, 90);
        expect(audio.enqueued, greaterThan(1));
        expect(audio.progress, greaterThan(1));
        expect(confirmed, greaterThan(0));
        expect(audio.cancels, greaterThan(0));
      } finally {
        await model.shutdown();
        await subscription.cancel();
        model.dispose();
        await File(receipt).writeAsString(
          jsonEncode({
            'userTranscripts': userTranscripts,
            'confirmedInterruptions': confirmed,
            'responseEnds': responseEnds,
            'audioChunksEnqueued': audio.enqueued,
            'nativeProgressReceipts': audio.progress,
            'nativeCancels': audio.cancels,
            'readyCues': audio.ready,
            'errors': errors,
            'capture':
                'licensed VOiCES fixture; physical microphone not opened',
            'backend': 'controlled existing state copy; cloud APIs real',
          }),
        );
      }
    },
    timeout: const Timeout(Duration(minutes: 4)),
  );
}
