
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/secure_store.dart';
import 'package:sumoer/voice/windows_call.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const probe = String.fromEnvironment('SUMOER_PROBE_USER_DATA');
  testWidgets(
    'controlled existing state, native encryption and memory edit/readback',
    (tester) async {
      expect(probe, isNotEmpty, reason: 'Explicit isolated state is mandatory');
      expect(
        probe,
        contains('/.runtime/'),
        reason: 'Never run against formal state',
      );
      final model = AppController(voice: WindowsCall());
      await model.initialize(args: ['--sumoer-user-data-dir=$probe']);
      expect(model.connected, isTrue);
      expect(model.historyTotal, greaterThan(100));
      expect(model.memories, isNotEmpty);
      await tester.pumpWidget(SumoerApp(model: model));
      await tester.pumpAndSettle();
      const secure = SecureStore();
      await secure.write(
        key: 'upgrade-acceptance',
        value: 'native encryption roundtrip',
      );
      expect(
        await secure.read(key: 'upgrade-acceptance'),
        'native encryption roundtrip',
      );
      final prefs = await SharedPreferences.getInstance();
      expect(
        prefs.getString('secure.upgrade-acceptance'),
        isNot(contains('native encryption')),
      );
      await prefs.remove('secure.upgrade-acceptance');
      final original = Map<String, dynamic>.from(
        model.memories.firstWhere(
          (v) => v['status'] != 'historical' && v['kind'] != 'rule',
        ),
      );
      final editedTitle = '副本验收：${original['title']}';
      await tester.tap(find.text('记忆').last);
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byType(TextField).first,
        original['title'] as String,
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byType(PopupMenuButton<String>).first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('编辑'));
      await tester.pumpAndSettle();
      final fields = find.descendant(
        of: find.byType(AlertDialog),
        matching: find.byType(TextField),
      );
      await tester.enterText(fields.first, editedTitle);
      await tester.tap(find.text('保存').last);
      final deadline = DateTime.now().add(const Duration(seconds: 100));
      while (find.byType(AlertDialog).evaluate().isNotEmpty &&
          DateTime.now().isBefore(deadline)) {
        await tester.pump(const Duration(milliseconds: 100));
        await Future<void>.delayed(const Duration(milliseconds: 100));
        if (model.error != null) fail('Memory save failed: ${model.error}');
      }
      expect(find.byType(AlertDialog), findsNothing);
      expect(
        model.memories.firstWhere((v) => v['id'] == original['id'])['title'],
        editedTitle,
      );
      await model.refreshAll();
      expect(
        model.memories.firstWhere((v) => v['id'] == original['id'])['title'],
        editedTitle,
      );
      expect(
        await model.saveMemory(
          '${original['id']}',
          '${original['title'] ?? ''}',
          '${original['content'] ?? original['memory']}',
          '${original['kind'] ?? 'fact'}',
        ),
        isTrue,
        reason: model.error,
      );
      await model.shutdown();
      model.dispose();
    },
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
