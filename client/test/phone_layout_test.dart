import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';

void main() {
  testWidgets('compact phone keeps conversation controls visible without overflow', (tester) async {
    await tester.binding.setSurfaceSize(const Size(360, 524));
    final model = AppController()..health = {'ok': true};
    try {
      await tester.pumpWidget(SumoerApp(model: model));
      await tester.pump();
      expect(tester.takeException(), isNull);
      expect(find.byTooltip('发送'), findsOneWidget);
      expect(find.text('今晚还没有通话'), findsOneWidget);
    } finally {
      model.dispose();
      await tester.binding.setSurfaceSize(null);
    }
  });
}
