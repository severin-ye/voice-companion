import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/lan_credential.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/voice/windows_call.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const probe = String.fromEnvironment('SUMOER_PROBE_USER_DATA');
  const output = String.fromEnvironment('SUMOER_PROBE_SCREENSHOT');
  testWidgets(
    'desktop mode switch shares existing state over real pinned LAN TLS',
    (tester) async {
      expect(probe, contains('/.runtime/'));
      final model = AppController(voice: WindowsCall());
      SumoerApi? phone;
      try {
        await model.initialize(args: ['--sumoer-user-data-dir=$probe']);
        expect(model.connected, isTrue);
        expect(model.hosting, isFalse);
        final api = model.api;
        final identity = (model.health!['instance'] as Map)['dataIdentity'];
        final count = model.historyTotal;
        expect(model.memories.length, greaterThanOrEqualTo(47));
        await tester.pumpWidget(
          RepaintBoundary(
            key: const Key('screen'),
            child: SumoerApp(model: model),
          ),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('服务器模式').first);
        for (
          var i = 0;
          i < 200 && (model.modeChanging || !model.hosting);
          i++
        ) {
          await tester.pump(const Duration(milliseconds: 100));
        }
        expect(model.hosting, isTrue, reason: model.error);
        await tester.pumpAndSettle();
        expect(find.text('把墨儿带到枕边'), findsOneWidget);
        expect(find.text('复制手机连接凭证'), findsOneWidget);
        expect(model.api, same(api));
        final entry = (model.lanHost['credentials'] as List).first as Map;
        final credential = LanCredential.parse(entry['credential'] as String);
        phone = SumoerApi(
          origin: credential.origin,
          token: credential.token,
          certificateSha256: credential.certificateSha256,
        );
        final health = await phone.connection();
        expect((health['instance'] as Map)['dataIdentity'], identity);
        expect((await phone.history(limit: 1))['total'], count);
        expect(
          ((await phone.memories())['memories'] as List).length,
          model.memories.length,
        );
        await model.refreshLanHost();
        await tester.pumpAndSettle();
        expect(model.lanHost['phoneConnected'], isTrue);
        expect(find.text('手机已连接'), findsOneWidget);
        expect(find.text('最近的对话'), findsOneWidget);
        expect(model.messages, isNotEmpty);
        await model.startCall();
        expect(model.calling, isFalse);
        if (output.isNotEmpty) {
          final boundary = tester.renderObject<RenderRepaintBoundary>(
            find.byKey(const Key('screen')),
          );
          final image = await boundary.toImage(pixelRatio: 1);
          final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
          await File(output).writeAsBytes(bytes!.buffer.asUint8List());
          image.dispose();
        }
        await tester.tap(find.text('原生模式').first);
        for (var i = 0; i < 100 && model.modeChanging; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }
        expect(model.hosting, isFalse, reason: model.error);
        expect(model.api, same(api));
        expect(model.historyTotal, count);
        await expectLater(phone.health(), throwsA(anything));
        expect((await model.api.health())['ok'], isTrue);
      } finally {
        phone?.close();
        await model.shutdown();
        model.dispose();
      }
    },
  );
}
