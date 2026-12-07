import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/voice/native_call.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const credential = String.fromEnvironment('SUMOER_LAN_CREDENTIAL');
  testWidgets(
    'Android pairs over pinned LAN TLS and keeps native call in background',
    (tester) async {
      expect(credential, startsWith('sumoer-lan-v1:'));
      final model = AppController(voice: NativeCall());
      try {
        await model.initialize();
        await tester.pumpWidget(SumoerApp(model: model));
        expect(
          await model.connectCredential(credential),
          isTrue,
          reason: model.error,
        );
        expect(model.historyTotal, greaterThanOrEqualTo(757));
        expect(model.memories.length, greaterThanOrEqualTo(47));
        await tester.pumpAndSettle();
        // The runner grants RECORD_AUDIO to this isolated emulator installation.
        // No real device permission or host microphone is changed.
        debugPrint('LAN_DEVICE_READY_TO_CALL');
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(seconds: 8)),
        );
        debugPrint('LAN_DEVICE_STARTING_CALL');
        await model.startCall();
        final deadline = DateTime.now().add(const Duration(seconds: 45));
        while (model.callState != 'connected' &&
            DateTime.now().isBefore(deadline)) {
          await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 250)),
          );
        }
        expect(model.callState, 'connected', reason: model.error);
        debugPrint('LAN_DEVICE_CALL_CONNECTED');
        await tester.pumpAndSettle();
        final transcript = find.byWidgetPredicate(
          (widget) => widget is ListView && widget.controller != null,
        );
        final controller = tester.widget<ListView>(transcript).controller!;
        expect(controller.position.maxScrollExtent, greaterThan(200));
        for (var i = 0; i < 4; i++) {
          controller.jumpTo(controller.position.maxScrollExtent);
          await tester.pumpAndSettle();
        }
        await tester.drag(transcript, const Offset(0, 220));
        await tester.pumpAndSettle();
        expect(controller.position.extentAfter, greaterThan(100));
        final readingAt = controller.offset;
        for (var i = 0; i < 5; i++) {
          await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 300)),
          );
          model.update();
          await tester.pump(const Duration(milliseconds: 300));
        }
        expect(controller.offset, closeTo(readingAt, 1));
        expect(model.callState, 'connected', reason: model.error);
        debugPrint('LAN_DEVICE_CALL_SCROLL_PASSED');
        // Parent presses Home and turns off the emulator screen during this wait.
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(seconds: 25)),
        );
        expect(model.callState, 'connected', reason: model.error);
        debugPrint('LAN_DEVICE_BACKGROUND_CALL_ALIVE');
        await model.stopCall();
        final stopped = DateTime.now().add(const Duration(seconds: 20));
        while (model.calling && DateTime.now().isBefore(stopped)) {
          await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 100)),
          );
        }
        expect(model.callState, 'closed', reason: model.error);
        debugPrint('LAN_DEVICE_CALL_CLOSED');
      } finally {
        await model.shutdown();
        model.dispose();
      }
    },
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
