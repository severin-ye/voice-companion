import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';

void main() {
  testWidgets(
    'disconnected Windows startup offers common server without local recovery',
    (tester) async {
      final model = AppController()..error = '服务器暂时不可用';
      try {
        await tester.pumpWidget(SumoerApp(model: model));
        expect(find.text('重试启动本机服务'), findsNothing);
        expect(find.text('连接共同的服务器'), findsOneWidget);
        expect(find.textContaining('电脑和手机共用服务器'), findsOneWidget);
        expect(find.text('电脑生成的连接凭证'), findsNothing);
        expect(find.textContaining('本机服务未启动'), findsNothing);
        expect(model.connected, isFalse);
      } finally {
        model.dispose();
      }
    },
    skip: !Platform.isWindows,
  );
}
