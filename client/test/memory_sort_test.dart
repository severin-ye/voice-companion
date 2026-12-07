import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/memory_view.dart';

import 'memory_view_test.dart' show memory;

void main() {
  test(
    'all fields and directions use parsed dates, stable ties, unknown last',
    () {
      final a = memory('a', body: 'a')..['createdAt'] = '2026-01-01T00:00:00Z';
      final b = memory('b', body: 'b')
        ..['createdAt'] = '2025-12-31T20:00:00-05:00';
      final c = memory('c', body: 'c')..['createdAt'] = 'invalid';
      a['updatedAt'] = '2026-03-01T00:00:00Z';
      b['updatedAt'] = '2026-02-01T00:00:00Z';
      (a['record'] as Map)['priority'] = 'P0';
      (b['record'] as Map)['priority'] = 'P3';
      (c['record'] as Map)['priority'] = 'P3';
      final groups = groupMemories([c, b, a]);
      List ids(String mode, String order) => sortMemoryGroups(
        groups,
        mode: mode,
        order: order,
      ).map((g) => g.representative['id']).toList();
      expect(ids('importance', 'desc'), ['a', 'b', 'c']);
      expect(ids('importance', 'asc'), ['b', 'c', 'a']);
      expect(ids('created', 'desc'), ['b', 'a', 'c']);
      expect(ids('created', 'asc'), ['a', 'b', 'c']);
      expect(ids('updated', 'desc'), ['a', 'b', 'c']);
      expect(ids('updated', 'asc'), ['b', 'a', 'c']);
      b['createdAt'] = a['createdAt'];
      expect(ids('created', 'desc'), ['a', 'b', 'c']);
      a['createdAt'] = '2026-01-01T00:00:00.123001Z';
      b['createdAt'] = '2026-01-01T00:00:00.123999Z';
      expect(ids('created', 'desc'), ['a', 'b', 'c']);
      expect(ids('created', 'asc'), ['a', 'b', 'c']);
    },
  );
  test('filtered duplicates cannot set rank; originals and strong evidence survive', () {
    final strong = memory('a', title: 'strong', evidence: 'confirmed')
      ..['createdAt'] = '2020-01-01T00:00:00Z';
    final matching = memory('b', title: 'matching')
      ..['createdAt'] = '2026-01-01T00:00:00Z';
    (strong['record'] as Map)['priority'] = 'P0';
    (matching['record'] as Map)['priority'] = 'P3';
    final group = groupMemories([strong, matching]);
    final filtered = filterMemoryGroups(
      group,
      priority: 'P3',
      query: 'matching',
    ).single;
    expect(filtered.originals.length, 2);
    expect(filtered.representative['id'], 'a');
    expect(filtered.sortPriority, 'P3');
    expect(filtered.createdAt, DateTime.utc(2026));
    expect(group.single.createdAt, DateTime.utc(2020));
  });
  test('invalid calendar and ambiguous local dates stay unknown', () {
    for (final value in [
      '2026-02-30T00:00:00Z',
      '2026-01-01',
      '2026-01-01T12:00:00',
      '2026-01-01T24:00:00Z',
    ]) {
      expect(memorySortDate(value), isNull);
    }
  });
  test('sort preference survives controller reentry and restart', () async {
    SharedPreferences.setMockInitialValues({});
    final first = AppController();
    await first.loadMemorySort();
    expect(first.memorySortMode, 'importance');
    expect(first.memorySortOrder, 'desc');
    await first.setMemorySort(mode: 'created', order: 'asc');
    await first.loadMemorySort();
    expect(first.memorySortMode, 'created');
    final next = AppController();
    await next.loadMemorySort();
    expect(next.memorySortMode, 'created');
    expect(next.memorySortOrder, 'asc');
    first.dispose();
    next.dispose();
  });
  for (final width in [360.0, 1280.0]) {
    testWidgets(
      'sorting controls and evidence survive reorder at $width and 1.5 scale',
      (t) async {
        await t.binding.setSurfaceSize(Size(width, 1800));
        addTearDown(() => t.binding.setSurfaceSize(null));
        final a = memory('a', body: 'first synthetic')
          ..['createdAt'] = '2020-01-01T00:00:00Z';
        final b = memory('b', body: 'second synthetic')
          ..['createdAt'] = '2026-01-01T00:00:00Z';
        await t.pumpWidget(
          MaterialApp(
            builder: (context, child) => MediaQuery(
              data: MediaQuery.of(context)
                  .copyWith(textScaler: const TextScaler.linear(1.5)),
              child: child!,
            ),
            home: Scaffold(
              body: MemoryView(
                memories: [a, b],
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
        final evidence = find.byKey(const PageStorageKey('memory-evidence-a'));
        await t.ensureVisible(evidence);
        await t.tap(evidence);
        await t.pumpAndSettle();
        expect(
          t.widget<ExpansionTile>(evidence).key,
          const PageStorageKey('memory-evidence-a'),
        );
        final created = find.byKey(const ValueKey('memory-sort-created'));
        await t.ensureVisible(created);
        await t.tap(created);
        await t.pumpAndSettle();
        final direction = find.byKey(const ValueKey('memory-sort-direction'));
        await t.ensureVisible(direction);
        await t.tap(direction);
        await t.pumpAndSettle();
        expect(find.text('最早在前'), findsOneWidget);
        await t.ensureVisible(evidence);
        await t.pumpAndSettle();
        expect(find.text('范围：本人 · 现实'), findsOneWidget);
        expect(t.takeException(), isNull);
      },
    );
  }
}
