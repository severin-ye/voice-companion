import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';

void main() {
  testWidgets(
    'server page shows phone and call state with shared recent dialogue',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 900));
      final model = AppController()..health = {'ok': true};
      model.lanHost = {
        'enabled': true,
        'phoneConnected': true,
        'callState': 'active',
        'activeCalls': 1,
        'credentials': [],
      };
      model.messages = [
        {'role': 'user', 'content': '手机这轮对话', 'status': 'completed'},
      ];
      try {
        await tester.pumpWidget(SumoerApp(model: model));
        await tester.pump();
        expect(find.text('手机已连接'), findsOneWidget);
        expect(find.text('手机通话中'), findsOneWidget);
        expect(find.text('最近的对话'), findsOneWidget);
        expect(find.text('手机这轮对话'), findsOneWidget);
        model.lanHost = {...model.lanHost, 'callState': 'reconnecting'};
        model.update();
        await tester.pump();
        expect(find.text('手机正在重连'), findsOneWidget);
        model.serverStatusStale = true;
        model.update();
        await tester.pump();
        expect(find.text('状态暂未更新'), findsOneWidget);
        expect(find.text('手机通话中'), findsNothing);
        expect(tester.takeException(), isNull);
      } finally {
        await tester.pumpWidget(const SizedBox());
        model.dispose();
        await tester.binding.setSurfaceSize(null);
      }
    },
  );
}
