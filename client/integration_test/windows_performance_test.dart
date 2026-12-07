import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/voice/windows_call.dart';

// Observe real bridge receipts; capture/start/output all remain native.
class _ObservedAudio extends MethodChannel {
  _ObservedAudio() : super('sumoer/observed-audio');
  static const native = MethodChannel('sumoer/audio');
  int enqueued = 0, played = 0;
  @override
  void setMethodCallHandler(Future<dynamic> Function(MethodCall)? handler) {
    native.setMethodCallHandler(
      handler == null
          ? null
          : (call) async {
              final event = call.arguments as Map;
              if (event['type'] == 'progress' &&
                  (event['playedBytes'] as num? ?? 0) > 0) {
                played++;
              }
              return handler(call);
            },
    );
  }

  @override
  Future<T?> invokeMethod<T>(String method, [dynamic arguments]) async {
    final result = await native.invokeMethod<T>(method, arguments);
    if (method == 'enqueue') enqueued++;
    return result;
  }
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const probe = String.fromEnvironment('SUMOER_PROBE_USER_DATA');
  const output = String.fromEnvironment('SUMOER_PERFORMANCE_RECEIPT');
  testWidgets(
    'existing state, actual audio startup/redial and rendered pixels',
    (tester) async {
      expect(probe, contains('/.runtime/'));
      expect(output, contains('/.runtime/'));
      final audio = _ObservedAudio();
      final voice = WindowsCall(channel: audio);
      final model = AppController(voice: voice);
      final events = <Map<String, dynamic>>[], rounds = <Map<String, int>>[];
      final errors = <String>[];
      final sub = voice.events.listen((event) {
        if (event['event'] == 'diagnostics') {
          events.add({
            for (final key in [
              'phase',
              'elapsedMs',
              'queuedFrames',
              'captureBackend',
              'echoCancellation',
            ])
              if (event.containsKey(key)) key: event[key],
          });
        }
        if (event['event'] == 'error' || event['event'] == 'session_end_sync') {
          errors.add('${event['message']}');
        }
        if (event['event'] == 'message' && event['message'] is Map) {
          final message = event['message'] as Map;
          if (message['type'] == 'error') {
            errors.add('${message['code'] ?? 'service_error'}');
          }
        }
      });
      final boundary = GlobalKey();
      try {
        await tester.runAsync(
          () => model.initialize(args: ['--sumoer-user-data-dir=$probe']),
        );
        expect(model.connected, isTrue, reason: model.error);
        await tester.pumpWidget(
          RepaintBoundary(
            key: boundary,
            child: SumoerApp(model: model),
          ),
        );
        await tester.pumpAndSettle();
        final image =
            await (boundary.currentContext!.findRenderObject()
                    as RenderRepaintBoundary)
                .toImage(pixelRatio: 2);
        final png = await image.toByteData(format: ui.ImageByteFormat.png);
        await File('$output.png').writeAsBytes(png!.buffer.asUint8List());
        image.dispose();
        for (var i = 0; i < 3; i++) {
          final watch = Stopwatch()..start();
          await tester.runAsync(model.startCall);
          await tester
              .pump(); // Deliver the transport's asynchronous state event.
          final connectedMs = watch.elapsedMilliseconds;
          expect(model.callState, 'connected', reason: model.error);
          expect(connectedMs, lessThan(5000));
          // Actual native capture continues while normal UI controls are used.
          await tester.pump();
          await tester.tap(find.text('设置').last);
          await tester.pump();
          // The isolated fixture must permit a greeting. Give its real cloud
          // response time to reach hardware before hanging up; the last long
          // redial may correctly be silent during the two-hour greeting cooldown.
          for (var tick = 0; tick < (i == 0 ? 450 : i == 2 ? 600 : 20); tick++) {
            await tester.runAsync(
              () => Future<void>.delayed(const Duration(milliseconds: 100)),
            );
            await tester.pump();
            if (i == 0 && audio.enqueued > 0 && audio.played > 0) break;
          }
          expect(model.callState, 'connected', reason: model.error);
          await tester.tap(find.text('通话').last);
          await tester.pump();
          watch.reset();
          await tester.runAsync(model.stopCall);
          await tester.pump();
          rounds.add({
            'connectedMs': connectedMs,
            'closedMs': watch.elapsedMilliseconds,
          });
          expect(model.callState, 'closed', reason: model.error);
          // End-session acknowledgement is asynchronous after native shutdown.
          await tester.runAsync(
            () => Future<void>.delayed(const Duration(seconds: 1)),
          );
          await tester.pump();
          expect(errors, isEmpty);
        }
        expect(
          audio.enqueued,
          greaterThan(0),
          reason: 'A real cloud reply must reach the native playback path',
        );
        expect(
          audio.played,
          greaterThan(0),
          reason: 'Native hardware progress must acknowledge playback',
        );
      } finally {
        await tester.runAsync(model.shutdown);
        await sub.cancel();
        model.dispose();
        await File(output).writeAsString(
          jsonEncode({
            'rounds': rounds,
            'diagnostics': events,
            'audioChunks': audio.enqueued,
            'nativePlaybackReceipts': audio.played,
            'errors': errors,
            'microphoneRecordingSaved': false,
          }),
        );
      }
    },
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
