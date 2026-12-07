import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
// This diagnostic explicitly checks the same transitive plugin used by prefs.
// ignore: depend_on_referenced_packages
import 'package:path_provider_windows/path_provider_windows.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/data/secure_store.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/voice/windows_call.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const receipt = String.fromEnvironment('SUMOER_CONNECTION_READ_RECEIPT');
  testWidgets('native preferences and DPAPI read only presence receipt', (
    tester,
  ) async {
    expect(Platform.isWindows, isTrue);
    expect(
      receipt,
      isNotEmpty,
      reason: 'Explicit receipt destination required',
    );
    final path = await PathProviderWindows().getApplicationSupportPath();
    final prefs = await SharedPreferences.getInstance();
    const secure = SecureStore();
    final origin = await secure.read(key: 'origin');
    final access = await secure.read(key: 'access');
    final remote = await secure.read(key: 'remoteCredential');
    final result = {
      'preferencesDirectory': path,
      'originCipherPresent': prefs.containsKey('secure.origin'),
      'accessCipherPresent': prefs.containsKey('secure.access'),
      'https': Uri.tryParse(origin ?? '')?.scheme == 'https',
      'accessNonempty': access?.trim().isNotEmpty == true,
      'manual': prefs.getString('currentConnection') == 'manualHttps',
      'remoteEmpty': remote == null || remote.isEmpty,
    };
    await File(receipt).writeAsString(jsonEncode(result));
    expect(result['https'], isTrue);
    expect(result['accessNonempty'], isTrue);
    expect(result['manual'], isTrue);
    if (const bool.fromEnvironment('SUMOER_VERIFY_STARTUP')) {
      final model = AppController(voice: WindowsCall());
      final transitions = <Map<String, dynamic>>[];
      model.addListener(
        () => transitions.add({
          'connected': model.connected,
          'connecting': model.connecting,
          'originPresent': model.origin.isNotEmpty,
          'callState': model.callState,
          'error': model.error,
          'sleeping': model.connectionSleeping,
        }),
      );
      try {
        await model
            .initialize(
              args: [
                '--sumoer-user-data-dir=${File(receipt).parent.path}/startup-copy',
              ],
            )
            .timeout(const Duration(seconds: 90));
        await File('$receipt.startup.json').writeAsString(
          jsonEncode({
            'connected': model.connected,
            'connecting': model.connecting,
            'callState': model.callState,
            'transitions': transitions,
          }),
        );
        expect(model.connected, isTrue, reason: model.error);
      } finally {
        await model.shutdown();
        model.dispose();
      }
    }
  }, skip: receipt.isEmpty);
}
