import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/voice/native_call.dart';

// Run against an owned synthetic backend, with no LAN origins in its credential.
// This exercises the embedded mesh, pinned Dart HTTP, native WSS and end sync;
// it does not call model APIs or stand in for physical phone audio acceptance.
void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const credential = String.fromEnvironment('SUMOER_REMOTE_CREDENTIAL');
  testWidgets('embedded remote transport retains a background native call', (tester) async {
    expect(credential, startsWith('sumoer-easytier-v1:'));
    final model = AppController(voice: NativeCall());
    try {
      await model.initialize();
      await tester.pumpWidget(SumoerApp(model: model));
      expect(await model.connectCredential(credential), isTrue, reason: model.error);
      expect(model.origin, startsWith('https://10.144.144.1:'));
      expect(model.historyTotal, 0);
      debugPrint('REMOTE_DEVICE_READY_TO_CALL');
      await tester.runAsync(() => Future<void>.delayed(const Duration(seconds: 8)));
      await model.startCall();
      final deadline = DateTime.now().add(const Duration(seconds: 35));
      while (model.callState != 'connected' && DateTime.now().isBefore(deadline)) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 250)));
      }
      expect(model.callState, 'connected', reason: model.error);
      debugPrint('REMOTE_DEVICE_CALL_CONNECTED');
      await tester.runAsync(() => Future<void>.delayed(const Duration(seconds: 25)));
      expect(model.callState, 'connected', reason: model.error);
      debugPrint('REMOTE_DEVICE_BACKGROUND_CALL_ALIVE');
      await model.stopCall();
      final stopped = DateTime.now().add(const Duration(seconds: 20));
      while (model.calling && DateTime.now().isBefore(stopped)) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
      }
      expect(model.callState, 'closed', reason: model.error);
      debugPrint('REMOTE_DEVICE_CALL_CLOSED');
    } finally { await model.shutdown(); model.dispose(); }
  }, timeout: const Timeout(Duration(minutes: 3)));
}
