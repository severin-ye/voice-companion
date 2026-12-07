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
  testWidgets('existing memory upgrade, evidence source, edit and restart', (
    tester,
  ) async {
    expect(probe, contains('/.runtime/memory-completion/'));
    final prefs = await SharedPreferences.getInstance();
    final previous = {for (final key in prefs.getKeys()) key: prefs.get(key)};
    AppController? model;
    try {
      model = AppController(voice: WindowsCall());
      await model.initialize(args: ['--sumoer-user-data-dir=$probe']);
      expect(model.connected, isTrue, reason: model.error);
      expect(model.historyTotal, greaterThanOrEqualTo(1097));
      expect(model.memories.length, greaterThanOrEqualTo(114));
      final ids = model.memories.map((m) => m['id']).toSet();
      final original = Map<String, dynamic>.from(
        model.memories.firstWhere((c) {
          final r = c['record'] as Map?;
          return r?['status'] == 'current' &&
              r?['category'] == 'communication_preference' &&
              r?['evidenceStatus'] == 'direct' &&
              r?['lifecycle'] == 'durable' &&
              r?['sources'] is List &&
              (r!['sources'] as List).isNotEmpty &&
              int.tryParse(
                    '${((r['sources'] as List).first as Map)['turnId']}',
                  ) !=
                  null;
        }),
      );
      final id = '${original['id']}';
      final content = '${original['content'] ?? original['memory']}';
      final search = content.substring(
        0,
        content.length > 10 ? 10 : content.length,
      );
      await tester.pumpWidget(SumoerApp(model: model));
      await tester.pumpAndSettle();
      await tester.tap(find.text('记忆').last);
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey('memoryStatus-current')),
        findsOneWidget,
      );
      expect(find.byKey(const ValueKey('memoryStatus-review')), findsOneWidget);
      await tester.enterText(
        find.byKey(const ValueKey('memorySearch')),
        search,
      );
      await tester.pumpAndSettle();
      final evidence = find.byKey(PageStorageKey('memory-evidence-$id'));
      await tester.ensureVisible(evidence);
      await tester.tap(evidence);
      await tester.pumpAndSettle();
      final source = find.byKey(ValueKey('memory-source-$id-0'));
      await Scrollable.ensureVisible(tester.element(source), alignment: .5);
      await tester.pumpAndSettle();
      expect(source.hitTestable(), findsOneWidget);
      await tester.tap(source);
      await tester.pumpAndSettle();
      expect(find.text('来源消息'), findsOneWidget);
      expect(
        find.text('记忆引用片段'),
        findsOneWidget,
        reason: 'Must resolve the real source turn, not only cached quotation fallback',
      );
      await tester.tap(find.text('关闭').last);
      await tester.pumpAndSettle();
      final edit = find.byKey(ValueKey('memory-edit-$id'));
      await Scrollable.ensureVisible(tester.element(edit), alignment: .5);
      await tester.pumpAndSettle();
      await tester.tap(edit);
      await tester.pumpAndSettle();
      final fields = find.descendant(
        of: find.byType(AlertDialog),
        matching: find.byType(TextField),
      );
      final editedTitle = '升级副本验收 ${id.substring(0, 8)}';
      await tester.enterText(fields.first, editedTitle);
      await tester.tap(find.text('保存').last);
      final deadline = DateTime.now().add(const Duration(seconds: 120));
      while (find.byType(AlertDialog).evaluate().isNotEmpty &&
          DateTime.now().isBefore(deadline)) {
        await tester.pump(const Duration(milliseconds: 100));
        await Future<void>.delayed(const Duration(milliseconds: 100));
        if (model.error != null) fail('Memory save failed: ${model.error}');
      }
      expect(find.byType(AlertDialog), findsNothing);
      await model.refreshAll();
      expect(
        model.memories.firstWhere((c) => c['id'] == id)['title'],
        editedTitle,
      );
      expect(
        await model.saveMemory(
          id,
          '${original['title']}',
          content,
          '${original['kind'] ?? 'preference'}',
        ),
        isTrue,
        reason: model.error,
      );
      await tester.pumpWidget(const SizedBox.shrink());
      await model.shutdown();
      model.dispose();
      model = AppController(voice: WindowsCall());
      await model.initialize(args: ['--sumoer-user-data-dir=$probe']);
      expect(model.connected, isTrue, reason: model.error);
      expect(model.historyTotal, greaterThanOrEqualTo(1097));
      expect(
        model.memories.map((c) => c['id']).toSet().containsAll(ids),
        isTrue,
      );
      expect(
        model.memories.firstWhere((c) => c['id'] == id)['title'],
        original['title'],
      );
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
  }, timeout: const Timeout(Duration(minutes: 5)));
}
