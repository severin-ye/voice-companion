import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/voice/windows_call.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const probe = String.fromEnvironment('SUMOER_PROBE_USER_DATA');
  testWidgets(
    'existing-state upgrade and native settings persist across restart',
    (tester) async {
      expect(probe, contains('/.runtime/'));
      final prefs = await SharedPreferences.getInstance();
      final previous = {for (final key in prefs.getKeys()) key: prefs.get(key)};
      AppController? model;
      try {
        model = AppController(voice: WindowsCall());
        await model.initialize(args: ['--sumoer-user-data-dir=$probe']);
        expect(model.connected, isTrue, reason: model.error);
        expect(model.historyTotal, greaterThanOrEqualTo(1097));
        expect(model.memories.length, greaterThanOrEqualTo(74));
        expect(model.memories.every((m) => m['record'] is Map), isTrue);
        await tester.pumpWidget(SumoerApp(model: model));
        await tester.pumpAndSettle();
        await tester.tap(find.text('设置').last);
        await tester.pumpAndSettle();
        final scroll = find
            .byWidgetPredicate(
              (w) => w is Scrollable && w.axisDirection == AxisDirection.down,
            )
            .last;
        await tester.scrollUntilVisible(
          find.text('抗干扰'),
          180,
          scrollable: scroll,
        );
        await tester.ensureVisible(find.text('抗干扰'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('抗干扰'));
        await tester.pumpAndSettle();
        final input = find.byKey(const Key('autoEndMinutes'));
        await tester.scrollUntilVisible(input, 180, scrollable: scroll);
        await tester.enterText(input, '23');
        await tester.testTextInput.receiveAction(TextInputAction.done);
        await tester.pumpAndSettle();
        expect(model.autoEndMinutes, 23);
        expect(prefs.getInt('autoEndMinutes'), 23);
        await tester.pumpWidget(const SizedBox.shrink());
        await model.shutdown();
        model.dispose();
        model = AppController(voice: WindowsCall());
        await model.initialize(args: ['--sumoer-user-data-dir=$probe']);
        expect(model.connected, isTrue, reason: model.error);
        expect(model.autoEndMinutes, 23);
        expect(model.interruptionSensitivity, 'noiseResistant');
        expect(model.historyTotal, greaterThanOrEqualTo(1097));
      } finally {
        await tester.pumpWidget(const SizedBox.shrink());
        if (model != null) {
          await model.shutdown();
          model.dispose();
        }
        for (final key in prefs.getKeys().difference(previous.keys.toSet())) {
          await prefs.remove(key);
        }
        for (final entry in previous.entries) {
          final value = entry.value;
          if (value is bool) {
            await prefs.setBool(entry.key, value);
          } else if (value is int) {
            await prefs.setInt(entry.key, value);
          } else if (value is double) {
            await prefs.setDouble(entry.key, value);
          } else if (value is String) {
            await prefs.setString(entry.key, value);
          } else if (value is List<String>) {
            await prefs.setStringList(entry.key, value);
          }
        }
      }
    },
    timeout: const Timeout(Duration(minutes: 4)),
  );
}
