import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';

void main() {
  testWidgets('body typography retains the intended system font instead of overriding it with Roboto', (tester) async {
    final model = AppController();
    try {
      await tester.pumpWidget(SumoerApp(model: model));
      final context = tester.element(find.byType(Scaffold).first);
      expect(Theme.of(context).textTheme.bodyMedium!.fontFamily, 'Microsoft YaHei');
    } finally { model.dispose(); }
  });
}
