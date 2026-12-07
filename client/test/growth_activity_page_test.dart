import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/widgets/growth_activity_page.dart';

// Synthetic fixtures only; never copy account-private conversations here.
Map<String, dynamic> story(int id) => {
  'id': 'synthetic:$id',
  'title': '合成故事$id',
  'summary': '合成摘要$id',
  'at': '2026-01-01',
  'steps': [
    {
      'title': '合成表达',
      'detail': '合成当场回应',
      'quotes': [
        {'speaker': 'user', 'text': '合成原话$id', 'recognitionStatus': 'pending'},
      ],
    },
  ],
  'saved': [
    {
      'id': 'card:$id',
      'content': '合成已保存$id',
      'version': 2,
      'status': 'current',
    },
  ],
  'before': {'content': '合成旧卡$id'},
  'limits': ['合成边界：没有后续使用凭据。'],
};

http.Response reply(Map<String, dynamic> value, [int code = 200]) =>
    http.Response(
      jsonEncode(value),
      code,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );

Future<void> open(
  WidgetTester tester,
  Future<http.Response> Function(http.Request) handler, {
  Size size = const Size(1100, 1800),
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final api = SumoerApi(
    origin: Uri.parse('https://synthetic.example'),
    token: 'synthetic-token',
    client: MockClient(handler),
  );
  addTearDown(api.close);
  await tester.pumpWidget(MaterialApp(home: GrowthActivityPage(api: api)));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('failed refresh preserves the story and retries the same page', (
    tester,
  ) async {
    final requests = <Uri>[];
    await open(tester, (request) async {
      requests.add(request.url);
      if (requests.length == 2) {
        return reply({'error': 'synthetic failure'}, 503);
      }
      return reply({
        'kind': 'growth',
        'items': [story(4)],
        'next': 'cursor:4',
      });
    });
    await tester.tap(find.byTooltip('刷新记录'));
    await tester.pumpAndSettle();
    expect(find.text('合成摘要4'), findsOneWidget);
    expect(find.textContaining('这次没有读到记录'), findsOneWidget);
    await tester.ensureVisible(find.text('重试'));
    await tester.tap(find.text('重试'));
    await tester.pumpAndSettle();
    expect(requests.last.queryParameters.containsKey('before'), isFalse);
    expect(find.textContaining('这次没有读到记录'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'narrative leads, originals and old cards collapse, reads authenticated',
    (tester) async {
      final requests = <http.Request>[];
      await open(tester, (request) async {
        requests.add(request);
        return reply({
          'kind': 'growth',
          'items': [story(1)],
          'next': null,
        });
      });
      expect(find.text('合成故事1'), findsWidgets);
      expect(find.text('合成摘要1'), findsOneWidget);
      expect(find.text('合成已保存1'), findsOneWidget);
      expect(find.text('合成原话1'), findsNothing);
      expect(find.text('合成旧卡1'), findsNothing);
      expect(find.text('合成边界：没有后续使用凭据。'), findsOneWidget);
      expect(find.textContaining('再次用到'), findsNothing);
      await tester.tap(find.text('对照原话（1 条）'));
      await tester.pumpAndSettle();
      expect(find.text('合成原话1'), findsOneWidget);
      expect(find.text('语音识别待核对 · 这段转写尚未确认'), findsOneWidget);
      await tester.ensureVisible(find.text('对照旧卡与整理依据'));
      await tester.tap(find.text('对照旧卡与整理依据'));
      await tester.pumpAndSettle();
      expect(find.text('合成旧卡1'), findsOneWidget);
      expect(requests.single.url.path, '/api/growth/stories');
      expect(
        requests.every(
          (r) =>
              r.method == 'GET' &&
              r.headers['X-Sumoer-Access'] == 'synthetic-token',
        ),
        isTrue,
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'pagination keeps returned source kind and cursor, selected originals reset',
    (tester) async {
      final requests = <Uri>[];
      await open(tester, (request) async {
        requests.add(request.url);
        final more = request.url.queryParameters['before'] == 'cursor:9';
        return reply({
          'kind': 'memory',
          'items': [story(more ? 8 : 9)],
          'next': more ? null : 'cursor:9',
        });
      });
      await tester.ensureVisible(find.text('加载更早记录'));
      await tester.tap(find.text('加载更早记录'));
      await tester.pumpAndSettle();
      expect(requests.last.queryParameters['kind'], 'memory');
      expect(requests.last.queryParameters['before'], 'cursor:9');
      await tester.ensureVisible(find.byTooltip('下一条'));
      await tester.tap(find.byTooltip('下一条'));
      await tester.pumpAndSettle();
      expect(find.text('合成摘要8'), findsOneWidget);
      expect(find.text('合成原话8'), findsNothing);
      expect(find.text('加载更早记录'), findsNothing);
      await tester.tap(find.byTooltip('刷新记录'));
      await tester.pumpAndSettle();
      expect(requests.last.queryParameters.containsKey('kind'), isFalse);
      expect(requests.last.queryParameters.containsKey('before'), isFalse);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'older endpoint uses explicit receipts without inventing narrative',
    (tester) async {
      final requests = <Uri>[];
      await open(tester, (request) async {
        requests.add(request.url);
        if (request.url.path == '/api/growth/stories') {
          return reply({'error': 'unsupported'}, 404);
        }
        return reply({
          'items': [
            {
              'id': 'receipt:1',
              'title': '合成旧回执',
              'input': [
                {'text': '合成旧原话'},
              ],
              'after': {'content': '合成回执正文'},
              'status': 'applied',
            },
          ],
          'next': null,
        });
      });
      expect(find.textContaining('当前服务尚未提供相处手记'), findsOneWidget);
      expect(find.textContaining('不据此补写互动经过'), findsOneWidget);
      expect(find.text('合成回执正文'), findsOneWidget);
      expect(find.text('合成旧原话'), findsNothing);
      expect(requests.last.queryParameters['kind'], 'growth');
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('service failure stays an error and does not request fallback', (
    tester,
  ) async {
    var calls = 0;
    await open(tester, (_) async {
      calls++;
      return reply({'error': 'synthetic failure'}, 503);
    });
    expect(calls, 1);
    expect(find.textContaining('这次没有读到记录'), findsOneWidget);
    expect(find.textContaining('当前没有可展示'), findsNothing);
    expect(find.text('重试'), findsOneWidget);
  });

  testWidgets(
    'empty stories do not manufacture a later response and phone fits',
    (tester) async {
      var calls = 0;
      await open(tester, (_) async {
        calls++;
        return reply({'kind': 'growth', 'items': [], 'next': null});
      }, size: const Size(390, 844));
      expect(calls, 1);
      expect(find.textContaining('当前没有可展示的相处手记'), findsOneWidget);
      expect(find.text('历史记忆整理'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('long narrative remains usable on phone', (tester) async {
    await open(
      tester,
      (_) async => reply({
        'kind': 'growth',
        'items': [story(3)],
        'next': null,
      }),
      size: const Size(390, 844),
    );
    await tester.ensureVisible(find.text('对照原话（1 条）'));
    await tester.tap(find.text('对照原话（1 条）'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('合成原话3'));
    expect(find.text('合成原话3'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
