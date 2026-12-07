import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/memory_view.dart';

Map<String, dynamic> memory(
  String id, {
  String title = '记录',
  String body = '合成正文',
  String world = 'real',
  String subject = 'user',
  String status = 'current',
  String evidence = 'direct',
}) => {
  'id': id,
  'title': title,
  'content': body,
  'record': {
    'world': world,
    'subject': subject,
    'status': status,
    'category': 'communication_preference',
    'priority': 'P1',
    'evidenceStatus': evidence,
    'recordedAt': '2026-10-20T10:00:00Z',
    'sources': [
      {
        'turnId': 7,
        'sessionId': 'synthetic-session',
        'quote': '合成原话',
        'at': '2026-10-19T10:00:00Z',
      },
    ],
  },
};

void main() {
  test('verified plans remain usable regardless of schedule dates', () {
    final plan = memory('future');
    (plan['record'] as Map).addAll(<String, Object>{
      'category': 'plan',
      'lifecycle': 'active',
      'validFrom': '2099-01-01',
      'validTo': '2000-01-01',
      'reviewAfter': '2000-01-01',
    });
    expect(memoryBucket(plan), 'current');
  });
  test('canonical plan progress wins over compatibility field', () {
    final c = memory('plan');
    (c['record'] as Map)['progress'] = 'cancelled';
    (c['record'] as Map)['planProgress'] = 'in_progress';
    expect(memoryPlanProgress(c), '已取消');
    (c['record'] as Map)['progress'] = 'rescheduled';
    expect(memoryPlanProgress(c), '已改期');
  });
  test(
    'grouping ignores titles but never scope state or complementary content',
    () {
      final a = memory('a', title: '1. 标题');
      final b = memory('b', title: '2. 另一个标题', body: '  合成正文  ');
      final rows = [
        a,
        b,
        memory('fiction', world: 'fictional'),
        memory('other', subject: 'other'),
        memory('candidate', status: 'candidate'),
        memory('history', status: 'superseded'),
        memory('extra', body: '合成正文，另有条件'),
      ];
      final groups = groupMemories(rows);
      expect(groups.length, 6);
      expect(groups.first.originals.map((c) => c['id']), ['a', 'b']);
      expect(rows.length, 7);
    },
  );
  test('missing scope cannot imply duplicate identity', () {
    final a = memory('a'), b = memory('b');
    (a['record'] as Map).remove('world');
    (b['record'] as Map).remove('world');
    expect(groupMemories([a, b]).length, 2);
    expect(memoryBucket(a), 'review');
  });
  test('direct without original cannot claim source and durable review date stays active', () {
    final missing = memory('missing');
    (missing['record'] as Map)['sources'] = [];
    expect(memoryEvidence(missing), '原话待补');
    expect(memoryBucket(missing), 'review');
    final durable = memory('durable');
    (durable['record'] as Map)['lifecycle'] = 'durable';
    (durable['record'] as Map)['reviewAfter'] = '2020-01-01';
    expect(memoryBucket(durable), 'current');
  });
  test(
    'candidate inferred conflicted legacy and expired are separate from active',
    () {
      for (final evidence in ['legacy', 'inferred', 'conflicted', '']) {
        expect(memoryBucket(memory('a', evidence: evidence)), 'review');
      }
      expect(memoryBucket(memory('a', status: 'candidate')), 'review');
      final expired = memory('a');
      (expired['record'] as Map)['reviewAfter'] = '2020-01-01';
      (expired['record'] as Map)['lifecycle'] = 'active';
      expect(memoryBucket(expired), 'review');
      expect(memoryBucket(memory('a', status: 'superseded')), 'history');
      expect(memoryBucket(memory('a')), 'current');
    },
  );
  test('filters match purpose importance and original quotes without deleting originals', () {
    final a = memory('a'), b = memory('b');
    (b['record'] as Map)['priority'] = 'P3';
    (b['record'] as Map)['category'] = 'plan';
    final g = groupMemories([a, b]);
    expect(
      filterMemoryGroups(
        g,
        priority: 'P3',
        category: 'plan',
        query: '合成原话',
      ).length,
      1,
    );
    expect(filterMemoryGroups(g, priority: 'P0'), isEmpty);
    expect(filterMemoryGroups(g, category: 'story'), isEmpty);
    expect(g.single.originals.length, 2);
    expect(memoryPriorities['P3'], '低频记忆');
  });
  test(
    'title repeated body and long title are omitted from primary display',
    () {
      expect(memoryShortTitle(memory('a', title: '合成正文')), '');
      expect(memoryShortTitle(memory('a', title: '长标题' * 15)), '');
      expect(memoryShortTitle(memory('a', title: '12. 简短标题')), '简短标题');
    },
  );
  for (final width in [320.0, 1280.0]) {
    testWidgets(
      'responsive view source and every grouped original operation at $width',
      (t) async {
        await t.binding.setSurfaceSize(Size(width, 1400));
        addTearDown(() => t.binding.setSurfaceSize(null));
        final events = <String>[];
        await t.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: MemoryView(
                memories: [
                  memory('a', title: '原件一'),
                  memory('b', title: '原件二'),
                ],
                onImport: () => events.add('import'),
                onRefresh: () => events.add('refresh'),
                onEdit: (c) => events.add('edit:${c['id']}'),
                onHistory: (c) => events.add('history:${c['id']}'),
                onDelete: (c) => events.add('delete:${c['id']}'),
                onSource: (s) => events.add('source:${s['turnId']}'),
              ),
            ),
          ),
        );
        await t.pumpAndSettle();
        expect(t.takeException(), isNull);
        final evidence = find.byKey(const PageStorageKey('memory-evidence-a'));
        await t.ensureVisible(evidence);
        await t.tap(evidence);
        await t.pumpAndSettle();
        expect(find.text('范围：本人 · 现实'), findsOneWidget);
        expect(find.text('合成原话'), findsOneWidget);
        expect(find.textContaining('2026-10-20'), findsWidgets);
        final source = find.byKey(const ValueKey('memory-source-a-0'));
        await t.ensureVisible(source);
        await t.tap(source);
        await t.pumpAndSettle();
        expect(events, ['source:7']);
        final originals = find.byKey(const ValueKey('memory-originals-a'));
        await t.ensureVisible(originals);
        await t.tap(originals);
        await t.pumpAndSettle();
        for (final id in ['a', 'b']) {
          for (final action in ['edit', 'history', 'delete']) {
            final button = find.byKey(ValueKey('memory-$action-$id'));
            await t.ensureVisible(button);
            await t.pumpAndSettle();
            await t.tap(button);
            await t.pumpAndSettle();
            expect(events, contains('$action:$id'));
          }
        }
        expect(t.takeException(), isNull);
      },
    );
  }
  testWidgets('review tab and search empty state remain usable', (t) async {
    await t.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: MemoryView(
            memories: [
              memory('a'),
              memory('b', evidence: 'legacy', body: '旧正文'),
            ],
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
    await t.pumpAndSettle();
    expect(find.text('旧正文'), findsNothing);
    await t.tap(find.byKey(const ValueKey('memoryStatus-review')));
    await t.pumpAndSettle();
    expect(find.text('旧正文'), findsOneWidget);
    expect(find.text('合成正文'), findsNothing);
    await t.enterText(find.byKey(const ValueKey('memorySearch')), '没有这条');
    await t.pumpAndSettle();
    expect(find.text('没有匹配的记忆，试试其他用途或关键词。'), findsOneWidget);
  });
  testWidgets('memory shows independent use priority and evidence dimensions', (
    t,
  ) async {
    final m = AppController()
      ..health = {'ok': true}
      ..memories = [memory('a')];
    addTearDown(() async {
      await t.pumpWidget(const SizedBox.shrink());
      m.dispose();
    });
    await t.pumpWidget(SumoerApp(model: m));
    await t.tap(find.text('记忆').last);
    await t.pumpAndSettle();
    expect(find.text('P1 重点记住'), findsOneWidget);
    expect(find.text('有原话'), findsOneWidget);
    expect(find.text('正在用 · 1'), findsOneWidget);
  });
  testWidgets('same body different titles is one group preserving originals', (
    t,
  ) async {
    final m = AppController()
      ..health = {'ok': true}
      ..memories = [memory('a', title: '标题一'), memory('b', title: '标题二')];
    addTearDown(() async {
      await t.pumpWidget(const SizedBox.shrink());
      m.dispose();
    });
    await t.pumpWidget(SumoerApp(model: m));
    await t.tap(find.text('记忆').last);
    await t.pumpAndSettle();
    expect(find.text('合成正文'), findsOneWidget);
    expect(find.text('2 条相同记录 · 查看原件'), findsOneWidget);
  });
  testWidgets(
    'scrolling lazy memory cards does not confuse expansion with scroll offset',
    (t) async {
      await t.binding.setSurfaceSize(const Size(390, 844));
      addTearDown(() => t.binding.setSurfaceSize(null));
      await t.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: MemoryView(
              memories: List.generate(
                25,
                (i) => memory('lazy-$i', body: '合成记录 $i。' * 12),
              ),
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
      await t.pumpAndSettle();
      for (var i = 0; i < 5; i++) {
        await t.drag(find.byType(CustomScrollView), const Offset(0, -500));
        await t.pumpAndSettle();
        expect(t.takeException(), isNull);
        expect(find.byType(ErrorWidget), findsNothing);
      }
    },
  );
  testWidgets(
    'grouped original evidence has its own expansion storage after scrolling',
    (t) async {
      await t.binding.setSurfaceSize(const Size(390, 844));
      addTearDown(() => t.binding.setSurfaceSize(null));
      final records = [
        memory('first', body: '同一段合成正文。' * 12),
        memory('second', body: '同一段合成正文。' * 12),
      ];
      await t.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: MemoryView(
              memories: records,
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
      await t.pumpAndSettle();
      await t.ensureVisible(
        find.byKey(const ValueKey('memory-originals-first')),
      );
      await t.pumpAndSettle();
      await t.tap(find.byKey(const ValueKey('memory-originals-first')));
      await t.pumpAndSettle();
      expect(t.takeException(), isNull);
      expect(find.byType(ErrorWidget), findsNothing);
    },
  );

  testWidgets(
    'scroll offset and evidence expansion restore independently on reentry',
    (t) async {
      await t.binding.setSurfaceSize(const Size(390, 844));
      addTearDown(() => t.binding.setSurfaceSize(null));
      final bucket = PageStorageBucket();
      Widget view(int generation) => MaterialApp(
        home: Scaffold(
          body: PageStorage(
            bucket: bucket,
            child: MemoryView(
              key: ValueKey(generation),
              memories: [
                memory('restore', body: '需要保留展开状态的合成正文。' * 8),
                memory('z-extra', body: '第二张卡片确保页面可以滚动。' * 10),
              ],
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
      await t.pumpWidget(view(1));
      await t.pumpAndSettle();
      final evidence = find.byKey(
        const PageStorageKey('memory-evidence-restore'),
      );
      await t.ensureVisible(evidence);
      await t.pumpAndSettle();
      await t.tap(evidence);
      await t.pumpAndSettle();
      expect(find.text('范围：本人 · 现实'), findsOneWidget);
      await t.drag(find.byType(CustomScrollView), const Offset(0, -80));
      await t.pumpAndSettle();
      final before = t
          .state<ScrollableState>(find.byType(Scrollable).last)
          .position
          .pixels;
      expect(before, greaterThan(0));
      await t.pumpWidget(view(2));
      await t.pumpAndSettle();
      expect(t.takeException(), isNull);
      expect(find.byType(ErrorWidget), findsNothing);
      expect(
        t.state<ScrollableState>(find.byType(Scrollable).last).position.pixels,
        closeTo(before, 1),
      );
      expect(find.text('范围：本人 · 现实'), findsOneWidget);
    },
  );
}
