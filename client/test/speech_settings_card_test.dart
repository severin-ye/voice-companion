import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/widgets/speech_settings_card.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';

Map<String, dynamic> snapshot({
  String provider = 'doubao',
  String revision = 'r1',
  int activeCalls = 0,
}) => {
  'schemaVersion': 1,
  'revision': revision,
  'provider': provider,
  'speaker': provider == 'doubao'
      ? 'zh_female_vv_uranus_bigtts'
      : 'longfeifei_v3',
  'model': 'synthetic',
  'activeCalls': activeCalls,
  'providers': [
    {
      'id': 'doubao',
      'label': '字节/豆包',
      'configured': true,
      'model': 'seed-tts-2.0',
      'speaker': 'zh_female_vv_uranus_bigtts',
      'voices': [
        {'id': 'zh_female_vv_uranus_bigtts', 'name': 'VV'},
        {'id': 'zh_female_xiaohe_uranus_bigtts', 'name': '小何'},
      ],
    },
    {
      'id': 'cosyvoice',
      'label': '阿里CosyVoice',
      'configured': true,
      'model': 'cosyvoice-v3-flash',
      'speaker': 'longfeifei_v3',
      'voices': [
        {'id': 'longfeifei_v3', 'name': '龙菲菲'},
      ],
    },
    {
      'id': 'breeze',
      'label': 'Breeze',
      'configured': false,
      'model': 'breeze-tts-2',
      'speaker': 'synthetic-breeze-voice',
      'voices': [
        {'id': 'synthetic-breeze-voice', 'name': '测试音色'},
      ],
    },
  ],
};
http.Response json(Map<String, dynamic> value, [int status = 200]) =>
    http.Response(
      jsonEncode(value),
      status,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );
SumoerApi api(Future<http.Response> Function(http.Request) handler) =>
    SumoerApi(
      origin: Uri.parse('https://synthetic.example'),
      token: 'test-token',
      client: MockClient(handler),
    );
Future<void> show(
  WidgetTester tester,
  SumoerApi service, {
  bool callActive = false,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(
          child: SpeechSettingsCard(api: service, callActive: callActive),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  for (final width in [320.0, 1024.0]) {
    testWidgets('real settings navigation exposes shared TTS at width $width', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(Size(width, 1000));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final service = api((_) async => json(snapshot()));
      final model = AppController(api: service)..health = {'ok': true};
      try {
        await tester.pumpWidget(SumoerApp(model: model));
        await tester.tap(find.text('设置').last);
        await tester.pumpAndSettle();
        await tester.scrollUntilVisible(
          find.byKey(const Key('tts-provider')),
          200,
          scrollable: find.byType(Scrollable).last,
        );
        expect(find.byType(SpeechSettingsCard), findsOneWidget);
        expect(find.text('VV'), findsOneWidget);
        expect(tester.takeException(), isNull);
      } finally {
        await tester.pumpWidget(const SizedBox.shrink());
        model.dispose();
        service.close();
      }
    });
  }
  testWidgets(
    'loads shared voice without writing; switching needs explicit save and revision',
    (tester) async {
      final writes = <http.Request>[];
      final service = api((r) async {
        if (r.method == 'GET') return json(snapshot());
        writes.add(r);
        return json(snapshot(provider: 'cosyvoice', revision: 'r2'));
      });
      addTearDown(service.close);
      await show(tester, service);
      expect(find.textContaining('电脑和手机共用'), findsOneWidget);
      expect(writes, isEmpty);
      await tester.tap(find.byKey(const Key('tts-provider')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('阿里CosyVoice').last);
      await tester.pumpAndSettle();
      expect(find.text('龙菲菲'), findsOneWidget);
      expect(writes, isEmpty);
      await tester.tap(find.byKey(const Key('tts-save')));
      await tester.pumpAndSettle();
      expect(jsonDecode(writes.single.body), {
        'revision': 'r1',
        'provider': 'cosyvoice',
        'speaker': 'longfeifei_v3',
      });
      expect(writes.single.url.path, '/api/speech-settings');
      expect(writes.single.method, 'PUT');
      expect(find.text('语音设置已保存，所有设备共用。'), findsOneWidget);
    },
  );
  testWidgets(
    'refresh reads another device choice and active calls block saving',
    (tester) async {
      var gets = 0;
      var puts = 0;
      final service = api((r) async {
        if (r.method == 'PUT') puts++;
        return json(
          snapshot(
            provider: ++gets == 1 ? 'doubao' : 'cosyvoice',
            activeCalls: gets == 1 ? 0 : 1,
          ),
        );
      });
      addTearDown(service.close);
      await show(tester, service);
      await tester.tap(find.byKey(const Key('tts-refresh')));
      await tester.pumpAndSettle();
      expect(find.text('龙菲菲'), findsOneWidget);
      expect(
        tester
            .widget<FilledButton>(find.byKey(const Key('tts-save')))
            .onPressed,
        isNull,
      );
      expect(find.textContaining('结束通话后'), findsOneWidget);
      expect(puts, 0);
    },
  );
  testWidgets(
    'custom exact voice ID is sent only after save and conflict keeps draft',
    (tester) async {
      Map<String, dynamic>? sent;
      final service = api((r) async {
        if (r.method == 'GET') return json(snapshot());
        sent = jsonDecode(r.body);
        return json({'error': '设置已变化'}, 409);
      });
      addTearDown(service.close);
      await show(tester, service);
      await tester.enterText(
        find.byKey(const Key('tts-speaker-id')),
        'Exact_Voice-01',
      );
      await tester.pumpAndSettle();
      expect(tester.widget<TextField>(find.byKey(const Key('tts-speaker-id'))).controller!.text, 'Exact_Voice-01');
      await tester.ensureVisible(find.byKey(const Key('tts-save')));
      await tester.pumpAndSettle();
      expect(tester.widget<FilledButton>(find.byKey(const Key('tts-save'))).onPressed, isNotNull);
      await tester.tap(find.byKey(const Key('tts-save')));
      await tester.pumpAndSettle();
      expect(sent?['speaker'], 'Exact_Voice-01');
      expect(find.textContaining('刷新'), findsWidgets);
      expect(
        tester
            .widget<TextField>(find.byKey(const Key('tts-speaker-id')))
            .controller!
            .text,
        'Exact_Voice-01',
      );
    },
  );
  for (final status in [401, 404, 503]) {
    testWidgets('unavailable server $status has retry and never writes', (
      tester,
    ) async {
      final requests = <String>[];
      final service = api((r) async {
        requests.add(r.method);
        return json({'error': 'synthetic'}, status);
      });
      addTearDown(service.close);
      await show(tester, service);
      expect(find.byKey(const Key('tts-refresh')), findsOneWidget);
      expect(requests, ['GET']);
      expect(find.byKey(const Key('tts-save')), findsNothing);
      if (status == 503) {
        expect(find.textContaining('无法读写'), findsOneWidget);
      }
    });
  }
  testWidgets(
    'old service response cannot populate a newly selected connection',
    (tester) async {
      final pending = Completer<http.Response>();
      final first = api((_) => pending.future);
      final next = api((_) async => json(snapshot(provider: 'cosyvoice')));
      addTearDown(first.close);
      addTearDown(next.close);
      await tester.pumpWidget(
        MaterialApp(home: SpeechSettingsCard(api: first)),
      );
      await tester.pump();
      await tester.pumpWidget(MaterialApp(home: SpeechSettingsCard(api: next)));
      await tester.pumpAndSettle();
      pending.complete(json(snapshot()));
      await tester.pumpAndSettle();
      expect(find.text('龙菲菲'), findsOneWidget);
    },
  );
  testWidgets(
    '320px large text layout has no overflow and local call disables editing',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(320, 1100));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      tester.platformDispatcher.textScaleFactorTestValue = 1.5;
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      final service = api((_) async => json(snapshot()));
      addTearDown(service.close);
      await show(tester, service, callActive: true);
      expect(tester.takeException(), isNull);
      expect(
        tester
            .widget<FilledButton>(find.byKey(const Key('tts-save')))
            .onPressed,
        isNull,
      );
    },
  );
}
