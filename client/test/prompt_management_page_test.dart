import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/widgets/prompt_management_page.dart';
import 'package:sumoer/widgets/owner_prompt_page.dart';

Map<String, dynamic> snapshot({
  String text = '原始 {{name}}',
  String revision = 'r1',
  int calls = 0,
  String mode = 'template',
}) => {
  'schemaVersion': 1,
  'revision': revision,
  'storeId': 'store1',
  'activeCalls': calls,
  'entries': [
    {
      'id': 'test',
      'group': '主对话',
      'title': '主提示词',
      'description': '用途说明',
      'usage': '每次对话',
      'source': 'shared/test',
      'defaultText': '默认 {{name}}',
      'variables': ['name'],
      'status': 'active',
      'text': text,
      'overridden': false,
      'editMode': mode,
      'history': [
        {
          'revision': 'old',
          'text': '旧 {{name}}',
          'action': 'save',
          'updatedAt': '昨天',
        },
      ],
    },
  ],
};
http.Response response(Map<String, dynamic> data, [int status = 200]) =>
    http.Response(
      jsonEncode(data),
      status,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );

class SwitchingModel extends AppController {
  SwitchingModel(this.service) : super(api: service) {
    health = {'ok': true};
  }
  SumoerApi service;
  @override
  SumoerApi get api => service;
  @override
  String get personaEditSource => service.origin.toString();
  void switchTo(SumoerApi next) {
    service = next;
    update();
  }
}

void main() {
  Future<SwitchingModel> open(
    WidgetTester tester,
    Future<http.Response> Function(http.Request) handler, {
    double width = 1000,
    double scale = 1,
  }) async {
    tester.view.physicalSize = Size(width, 1600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api = SumoerApi(
      origin: Uri.parse('https://test.example'),
      token: 'token',
      client: MockClient(handler),
    );
    final model = SwitchingModel(api);
    addTearDown(model.dispose);
    addTearDown(api.close);
    await tester.pumpWidget(
      MaterialApp(
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context)
              .copyWith(textScaler: TextScaler.linear(scale)),
          child: child!,
        ),
        home: PromptManagementPage(model: model),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('主提示词').first);
    await tester.pumpAndSettle();
    return model;
  }

  Future<void> edit(WidgetTester tester) async {
    await tester.ensureVisible(find.byKey(const Key('prompt-text')));
    await tester.enterText(find.byKey(const Key('prompt-text')), '草稿 {{name}}');
    await tester.pump();
  }

  Future<void> save(WidgetTester tester) async {
    await tester.scrollUntilVisible(
      find.text('保存修改'),
      400,
      scrollable: find
          .descendant(
            of: find.byKey(const Key('prompt-editor')),
            matching: find.byType(Scrollable),
          )
          .first,
    );
    await tester.tap(find.text('保存修改'));
    await tester.pumpAndSettle();
  }

  testWidgets('conflict preserves draft and never prints raw errors', (
    tester,
  ) async {
    await open(
      tester,
      (r) async => r.method == 'GET'
          ? response(snapshot())
          : response({'error': 'private token'}, 409),
    );
    await edit(tester);
    await save(tester);
    expect(
      tester
          .widget<TextField>(find.byKey(const Key('prompt-text')))
          .controller!
          .text,
      '草稿 {{name}}',
    );
    expect(find.textContaining('草稿已保留'), findsWidgets);
    expect(find.textContaining('private token'), findsNothing);
  });
  testWidgets('save reads back and uses global revision', (tester) async {
    String saved = '原始 {{name}}';
    final writes = <http.Request>[];
    await open(tester, (r) async {
      if (r.method == 'PUT') {
        writes.add(r);
        saved = jsonDecode(r.body)['text'];
        return response(snapshot(text: saved, revision: 'r2'));
      }
      return response(
        snapshot(text: saved, revision: saved.startsWith('草稿') ? 'r2' : 'r1'),
      );
    });
    await edit(tester);
    await save(tester);
    expect(jsonDecode(writes.single.body), {
      'revision': 'r1',
      'text': '草稿 {{name}}',
    });
    expect(find.text('修改已保存并核对'), findsOneWidget);
  });
  testWidgets('failed readback keeps unsaved draft', (tester) async {
    bool written = false;
    await open(tester, (r) async {
      if (r.method == 'PUT') {
        written = true;
        return response(snapshot(text: '草稿 {{name}}', revision: 'r2'));
      }
      if (written) throw Exception('offline');
      return response(snapshot());
    });
    await edit(tester);
    await save(tester);
    expect(find.text('修改已保存并核对'), findsNothing);
    expect(find.textContaining('草稿已保留'), findsWidgets);
  });
  testWidgets('switch service prevents writes', (tester) async {
    final writes = <http.Request>[];
    final model = await open(tester, (r) async {
      if (r.method != 'GET') writes.add(r);
      return response(snapshot());
    });
    await edit(tester);
    final other = SumoerApi(
      origin: Uri.parse('https://other.example'),
      token: 'other',
      client: MockClient((_) async => response(snapshot())),
    );
    addTearDown(other.close);
    model.switchTo(other);
    await tester.pump();
    await save(tester);
    expect(writes, isEmpty);
    expect(find.textContaining('连接已更换'), findsWidgets);
  });
  testWidgets('active calls disable saving', (tester) async {
    await open(tester, (r) async => response(snapshot(calls: 1)));
    await edit(tester);
    expect(
      tester
          .widget<FilledButton>(find.widgetWithText(FilledButton, '保存修改'))
          .onPressed,
      isNull,
    );
    expect(find.textContaining('结束通话后'), findsOneWidget);
  });
  testWidgets('320px large text and long body do not overflow', (tester) async {
    await open(
      tester,
      (r) async =>
          response(snapshot(text: List.filled(100, '长正文 {{name}}').join('\n'))),
      width: 320,
      scale: 2,
    );
    await tester.scrollUntilVisible(
      find.text('保存修改'),
      400,
      scrollable: find
          .descendant(
            of: find.byKey(const Key('prompt-editor')),
            matching: find.byType(Scrollable),
          )
          .first,
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });
  testWidgets('old service shows update message and no editor', (tester) async {
    final api = SumoerApi(
      origin: Uri.parse('https://old.example'),
      token: 'token',
      client: MockClient((_) async => response({}, 404)),
    );
    final m = AppController(api: api)..health = {'ok': true};
    addTearDown(m.dispose);
    addTearDown(api.close);
    await tester.pumpWidget(MaterialApp(home: PromptManagementPage(model: m)));
    await tester.pumpAndSettle();
    expect(find.textContaining('更新服务端'), findsOneWidget);
    expect(find.byKey(const Key('prompt-text')), findsNothing);
  });

  testWidgets('reload requires explicit draft discard', (tester) async {
    var reads = 0;
    await open(tester, (r) async {
      reads++;
      return response(snapshot());
    });
    await edit(tester);
    await tester.tap(find.text('重新加载'));
    await tester.pumpAndSettle();
    expect(find.text('放弃未保存的修改？'), findsOneWidget);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(reads, 1);
    expect(
      tester
          .widget<TextField>(find.byKey(const Key('prompt-text')))
          .controller!
          .text,
      '草稿 {{name}}',
    );
  });

  testWidgets('back protects draft until explicit discard', (tester) async {
    await open(tester, (_) async => response(snapshot()));
    await edit(tester);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('放弃未保存的修改？'), findsOneWidget);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(find.byType(PromptManagementPage), findsOneWidget);
    expect(
      tester
          .widget<TextField>(find.byKey(const Key('prompt-text')))
          .controller!
          .text,
      '草稿 {{name}}',
    );
  });

  testWidgets('owner entry opens original manual page without writes', (
    tester,
  ) async {
    final writes = <http.Request>[];
    await open(tester, (r) async {
      if (r.method != 'GET') writes.add(r);
      if (r.url.path == '/api/owner-prompt') {
        return response({'text': '保留正文', 'revision': 'o1', 'locked': true});
      }
      return response(snapshot(mode: 'owner'));
    });
    await tester.tap(find.text('打开年龄与亲密设定'));
    await tester.pumpAndSettle();
    expect(find.byType(OwnerPromptPage), findsOneWidget);
    expect(find.text('自动修改已锁定'), findsOneWidget);
    expect(writes, isEmpty);
  });

  testWidgets('restore confirms then uses revision and verifies readback', (
    tester,
  ) async {
    final writes = <http.Request>[];
    var restored = false;
    await open(tester, (r) async {
      if (r.method != 'GET') {
        writes.add(r);
        restored = true;
      }
      return response(
        snapshot(
          text: restored ? '默认 {{name}}' : '原始 {{name}}',
          revision: restored ? 'r2' : 'r1',
        ),
      );
    });
    await tester.ensureVisible(find.text('恢复默认'));
    await tester.tap(find.text('恢复默认'));
    await tester.pumpAndSettle();
    expect(writes, isEmpty);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('恢复默认'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('确认恢复'));
    await tester.pumpAndSettle();
    expect(writes.single.url.path, '/api/prompts/test/restore');
    expect(jsonDecode(writes.single.body), {'revision': 'r1'});
    expect(find.text('已恢复并核对，修改历史已保留'), findsOneWidget);
  });

  testWidgets('preview sends draft without saving or model calls', (
    tester,
  ) async {
    final requests = <http.Request>[];
    await open(tester, (r) async {
      requests.add(r);
      if (r.url.path.endsWith('/preview')) {
        return response({
          'id': 'test',
          'text': '草稿 {{name}}',
          'unresolved': ['name'],
          'revision': 'r1',
        });
      }
      return response(snapshot());
    });
    await edit(tester);
    await tester.ensureVisible(find.text('预览草稿'));
    await tester.tap(find.text('预览草稿'));
    await tester.pumpAndSettle();
    expect(
      requests.where((r) => r.method != 'GET').single.url.path,
      '/api/prompts/preview',
    );
    expect(find.text('仅渲染草稿，不保存、不调用模型。'), findsOneWidget);
    expect(find.text('尚未填入：name'), findsOneWidget);
  });

  testWidgets('late save response after service switch cannot clear draft', (
    tester,
  ) async {
    final pending = Completer<http.Response>();
    var reads = 0;
    final model = await open(tester, (r) async {
      if (r.method == 'PUT') return pending.future;
      reads++;
      return response(snapshot());
    });
    await edit(tester);
    await tester.ensureVisible(find.text('保存修改'));
    await tester.tap(find.text('保存修改'));
    await tester.pump();
    final other = SumoerApi(
      origin: Uri.parse('https://different.example'),
      token: 'token',
      client: MockClient((_) async => response(snapshot())),
    );
    addTearDown(other.close);
    model.switchTo(other);
    pending.complete(response(snapshot(text: '草稿 {{name}}', revision: 'r2')));
    await tester.pumpAndSettle();
    expect(reads, 1);
    expect(find.text('修改已保存并核对'), findsNothing);
    expect(
      tester
          .widget<TextField>(find.byKey(const Key('prompt-text')))
          .controller!
          .text,
      '草稿 {{name}}',
    );
    expect(find.textContaining('连接已更换'), findsOneWidget);
  });
}
