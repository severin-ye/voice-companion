import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/chat_recovery.dart';

void main() {
  test(
    'recovery values are bounded and reset affects only this settings block',
    () async {
      SharedPreferences.setMockInitialValues({
        'sleepMode': false,
        'speechVolume': 2.0,
        'recoveryWindowSeconds': 300,
        'recoveryCacheMiB': 64,
      });
      final model = AppController()
        ..sleepMode = false
        ..speechVolume = 2.0;
      model.cues['volume'] = 0.12;
      try {
        await model.saveRecoverySettings(seconds: 900, cacheMiB: 4);
        expect(model.recoveryWindowSeconds, 600);
        expect(model.recoveryCacheMiB, 8);
        await model.resetRecoverySettings();
        final prefs = await SharedPreferences.getInstance();
        expect(prefs.getInt('recoveryWindowSeconds'), 120);
        expect(prefs.getInt('recoveryCacheMiB'), 32);
        expect(prefs.getBool('sleepMode'), isFalse);
        expect(prefs.getDouble('speechVolume'), 2.0);
        expect(model.cues['volume'], .12);
        expect(model.settings['recoveryWindowSeconds'], 120);
        expect(RecoveryPreferences.window(double.nan), 120);
      } finally {
        model.dispose();
      }
    },
  );
}
