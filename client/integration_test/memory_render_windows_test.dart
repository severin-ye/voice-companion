import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:sumoer/memory_view.dart';

import '../test/support/memory_render_scenario.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('native memory sorting switches fields and both directions', (
    tester,
  ) async {
    final cards = renderScenarioCards().take(3).toList();
    for (var i = 0; i < cards.length; i++) {
      cards[i]['createdAt'] = '2026-10-${20 + i}T00:00:00Z';
      cards[i]['updatedAt'] = '2026-10-${22 - i}T00:00:00Z';
    }
    // Standalone view: no real preferences, backend, connection or microphone.
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: MemoryView(
            memories: cards,
            onImport: () {},
            onRefresh: () {},
            onEdit: (_) {},
            onHistory: (_) {},
            onDelete: (_) {},
            onSource: (_) {},
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    for (final mode in ['created', 'updated', 'importance']) {
      final field = find.byKey(ValueKey('memory-sort-$mode'));
      await tester.ensureVisible(field);
      await tester.pumpAndSettle();
      await tester.tap(field);
      await tester.pumpAndSettle();
      final direction = find.byKey(const ValueKey('memory-sort-direction'));
      for (var i = 0; i < 2; i++) {
        await tester.ensureVisible(direction);
        await tester.pumpAndSettle();
        await tester.tap(direction);
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
      }
    }
    expect(find.text('高的在前'), findsOneWidget);
    expect(find.byType(ErrorWidget), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });
  testWidgets('native Windows memory scroll, evidence and tab reentry', (
    tester,
  ) async {
    expect(Platform.isWindows, isTrue);
    await exerciseMemoryRendering(tester);
  });
  const fixture = String.fromEnvironment('SUMOER_MEMORY_RENDER_FIXTURE');
  if (fixture.isNotEmpty) {
    testWidgets('native Windows controlled real cards remain renderable', (
      tester,
    ) async {
      // Explicit local opt-in only. The fixture is never embedded in a package.
      expect(
        fixture.replaceAll('\\', '/'),
        contains('/.runtime/windows-memory-render/'),
      );
      final data = jsonDecode(File(fixture).readAsStringSync()) as Map;
      final cards = (data['memories'] as List)
          .map((c) => MemoryCard.from(c as Map))
          .toList();
      await exerciseMemoryRendering(tester, cards: cards);
    });
  }
}
