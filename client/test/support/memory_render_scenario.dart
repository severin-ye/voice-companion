import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/memory_view.dart';

// Synthetic content only. Also used by the native Windows integration test.
List<MemoryCard> renderScenarioCards() => [
  for (var i = 0; i < 36; i++)
    for (var copy = 0; copy < (i == 0 ? 2 : 1); copy++)
      {
        'id': 'render-$i-$copy',
        'title': '合成记忆 $i',
        'content': '第$i条合成记录，保留原话、用途与重要程度。' * 4,
        'record': {
          'world': 'real',
          'subject': 'user',
          'status': 'current',
          'category': 'stable_fact',
          'priority': 'P2',
          'evidenceStatus': 'direct',
          'recordedAt': '2026-10-21T00:00:00Z',
          'sources': [
            {
              'turnId': i * 2 + copy + 1,
              'sessionId': 'synthetic-render',
              'quote': '第$i条第$copy份的合成原话',
              'at': '2026-10-20T00:00:00Z',
            },
          ],
        },
      },
];

Future<void> exerciseMemoryRendering(
  WidgetTester tester, {
  List<MemoryCard>? cards,
}) async {
  final model = AppController()
    ..health = {'ok': true}
    ..memories = cards ?? renderScenarioCards();
  // No initialize(): no backend, cloud request, shared preferences or audio.
  addTearDown(() async {
    await tester.pumpWidget(const SizedBox.shrink());
    model.dispose();
  });
  void healthy() {
    expect(tester.takeException(), isNull);
    expect(find.byType(ErrorWidget), findsNothing);
  }

  final scroll = find.descendant(
    of: find.byType(MemoryView),
    matching: find.byType(CustomScrollView),
  );
  Finder originalEvidence(int copy) => find.descendant(
    of: find.byKey(PageStorageKey('memory-original-evidence-render-0-$copy')),
    matching: find.text('这条原件的依据'),
  );

  Future<void> showAndTap(Finder finder) async {
    // A native viewport can unmount the next original after expansion. Find
    // that original by identity and scroll it into the lazy list before tapping.
    if (finder.evaluate().isEmpty) {
      await tester.scrollUntilVisible(
        finder,
        300,
        scrollable: find
            .descendant(of: scroll, matching: find.byType(Scrollable))
            .first,
        maxScrolls: 50,
      );
    }
    await tester.ensureVisible(finder);
    await tester.pumpAndSettle();
    await tester.tap(finder.hitTestable());
    await tester.pumpAndSettle();
    healthy();
  }

  await tester.pumpWidget(SumoerApp(model: model));
  await tester.pumpAndSettle();
  await tester.tap(find.text('记忆').last);
  await tester.pumpAndSettle();
  healthy();
  if (cards == null) {
    await showAndTap(find.text('原话与依据').first);
    expect(find.text('第0条第0份的合成原话'), findsOneWidget);
    await showAndTap(find.byKey(const ValueKey('memory-originals-render-0-0')));
    for (var copy = 0; copy < 2; copy++) {
      await showAndTap(originalEvidence(copy));
    }
    // Main evidence and both originals must have independent expansion state.
    expect(find.text('第0条第0份的合成原话'), findsNWidgets(2));
    expect(find.text('第0条第1份的合成原话'), findsOneWidget);
  }

  var deepest = 0.0;
  for (var round = 0; round < 3; round++) {
    for (var step = 0; step < 8; step++) {
      await tester.drag(scroll, const Offset(0, -600));
      await tester.pumpAndSettle();
      healthy();
      final state = tester.state<ScrollableState>(
        find.descendant(of: scroll, matching: find.byType(Scrollable)).first,
      );
      if (state.position.pixels > deepest) deepest = state.position.pixels;
    }
    expect(deepest, greaterThan(3000));
    final otherEvidence = find.text('原话与依据').hitTestable();
    if (otherEvidence.evaluate().isNotEmpty) {
      await showAndTap(otherEvidence.first);
    }
    // Rebuild with fresh card objects as a periodic memory refresh does.
    model.memories = model.memories
        .map((c) => Map<String, dynamic>.from(c))
        .toList();
    model.update();
    await tester.pumpAndSettle();
    healthy();
    await tester.tap(find.text('旧话').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text('记忆').last);
    await tester.pumpAndSettle();
    healthy();
    for (var step = 0; step < 10; step++) {
      await tester.drag(scroll, const Offset(0, 650));
      await tester.pumpAndSettle();
      healthy();
    }
  }
  // The lazy list destroys offscreen cards. Their expansion state must restore.
  if (cards == null) {
    expect(find.text('第0条第0份的合成原话'), findsNWidgets(2));
    expect(find.text('第0条第1份的合成原话'), findsOneWidget);
    await showAndTap(originalEvidence(0));
    expect(find.text('第0条第0份的合成原话'), findsOneWidget);
    expect(find.text('第0条第1份的合成原话'), findsOneWidget);
  }
}
