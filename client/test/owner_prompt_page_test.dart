import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/widgets/owner_prompt_page.dart';

void main() {
  Map<String, dynamic> snapshot({
    bool locked = false,
    String text = '原始正文',
    String revision = 'r1',
  }) => {
    'name': '年龄与亲密设定',
    'text': text,
    'revision': revision,
    'locked': locked,
    'updatedAt': '2026-10-21T00:00:00Z',
    'ownerConfigured': false,
  };

  Future<void> open(
    WidgetTester tester,
    Future<http.Response> Function(http.Request) handler,
  ) async {
    tester.view.resetPhysicalSize();
    tester.view.physicalSize = const Size(1000, 1600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = SumoerApi(
      origin: Uri.parse('https://synthetic.example'),
      token: 'test-token',
      client: MockClient(handler),
    );
    addTearDown(api.close);
    await tester.pumpWidget(MaterialApp(home: OwnerPromptPage(api: api)));
    await tester.pumpAndSettle();
  }

  http.Response json(Map<String, dynamic> value, [int status = 200]) =>
      http.Response(
        jsonEncode(value),
        status,
        headers: {'content-type': 'application/json; charset=utf-8'},
      );

  testWidgets('no password and saving a locked setting keeps its lock', (
    tester,
  ) async {
    final writes = <http.Request>[];
    await open(tester, (request) async {
      if (request.method == 'GET') return json(snapshot(locked: true));
      writes.add(request);
      return json(snapshot(locked: true, text: '本人修改', revision: 'r2'));
    });
    expect(find.byType(TextField), findsOneWidget);
    expect(
      tester.widget<TextField>(find.byType(TextField)).obscureText,
      isFalse,
    );
    expect(find.textContaining('密码'), findsNothing);
    await tester.enterText(find.byKey(const Key('owner-prompt-text')), '本人修改');
    await tester.pump();
    await tester.tap(find.text('保存修改'));
    await tester.pumpAndSettle();
    expect(writes.single.method, 'PUT');
    expect(writes.single.url.path, '/api/owner-prompt/manual');
    expect(jsonDecode(writes.single.body), {
      'text': '本人修改',
      'expectedRevision': 'r1',
      'manualConfirmed': true,
    });
    expect(find.text('自动修改已锁定'), findsOneWidget);
    expect(find.text('锁定自动修改'), findsNothing);
  });

  testWidgets(
    'cancelling lock sends no write then confirming uses manual lock',
    (tester) async {
      final writes = <http.Request>[];
      await open(tester, (request) async {
        if (request.method == 'GET') return json(snapshot());
        writes.add(request);
        return json(snapshot(locked: true, revision: 'r2'));
      });
      await tester.tap(find.text('锁定自动修改'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(writes, isEmpty);
      await tester.tap(find.text('锁定自动修改'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('确认锁定'));
      await tester.pumpAndSettle();
      expect(writes.single.method, 'POST');
      expect(writes.single.url.path, '/api/owner-prompt/manual-lock');
      expect(jsonDecode(writes.single.body), {
        'expectedRevision': 'r1',
        'manualConfirmed': true,
      });
      expect(find.text('自动修改已锁定'), findsOneWidget);
    },
  );

  testWidgets('conflict preserves draft and offers reload and copy', (
    tester,
  ) async {
    await open(
      tester,
      (request) async => request.method == 'GET'
          ? json(snapshot())
          : json({'error': 'secret raw message'}, 409),
    );
    await tester.enterText(find.byKey(const Key('owner-prompt-text')), '冲突草稿');
    await tester.pump();
    await tester.tap(find.text('保存修改'));
    await tester.pumpAndSettle();
    expect(
      tester.widget<TextField>(find.byType(TextField)).controller!.text,
      '冲突草稿',
    );
    expect(find.textContaining('草稿已保留'), findsOneWidget);
    expect(find.text('复制草稿'), findsOneWidget);
    expect(find.text('重新加载'), findsOneWidget);
    expect(find.textContaining('secret'), findsNothing);
  });

  testWidgets('dirty draft disables locking', (tester) async {
    final writes = <http.Request>[];
    await open(tester, (request) async {
      if (request.method != 'GET') writes.add(request);
      return json(snapshot());
    });
    await tester.enterText(find.byKey(const Key('owner-prompt-text')), '未保存');
    await tester.pump();
    final button = tester.widget<OutlinedButton>(
      find.widgetWithText(OutlinedButton, '锁定自动修改'),
    );
    expect(button.onPressed, isNull);
    expect(writes, isEmpty);
  });

  testWidgets('failed initial load shows no invented unlocked state', (
    tester,
  ) async {
    await open(tester, (_) async => json({}, 404));
    expect(find.byType(TextField), findsNothing);
    expect(find.text('自动修改未锁定'), findsNothing);
    expect(find.textContaining('更新服务端'), findsOneWidget);
    expect(find.text('重试加载'), findsOneWidget);
  });

  testWidgets('phone viewport scrolls to save and lock without overflow', (
    tester,
  ) async {
    final writes = <http.Request>[];
    await open(tester, (request) async {
      if (request.method == 'GET') return json(snapshot());
      writes.add(request);
      return json(
        snapshot(
          text: '手机修改',
          revision: 'r2',
          locked: request.method == 'POST',
        ),
      );
    });
    tester.view.physicalSize = const Size(390, 844);
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('owner-prompt-text')), '手机修改');
    FocusManager.instance.primaryFocus?.unfocus();
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('保存修改'));
    await tester.tap(find.text('保存修改'));
    await tester.pumpAndSettle();
    expect(find.text('设定已保存'), findsOneWidget);
    await tester.ensureVisible(find.text('锁定自动修改'));
    await tester.tap(find.text('锁定自动修改'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('确认锁定'));
    await tester.pumpAndSettle();
    expect(writes.map((request) => request.method), ['PUT', 'POST']);
    expect(find.text('已锁定自动修改，你仍可手动编辑。'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
