import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';

void main() {
  testWidgets(
    'quarantined memories remain visible and clearly excluded from recall',
    (tester) async {
      SharedPreferences.setMockInitialValues({});
      final model = AppController()..health = {'ok': true};
      model.memories = [
        {
          'id': 'synthetic',
          'title': '旧记录',
          'content': '这条记录等待证据核对。',
          'source': 'dream',
          'record': {'status': 'candidate'},
        },
      ];
      try {
        await tester.pumpWidget(SumoerApp(model: model));
        await tester.tap(find.text('记忆').last);
        await tester.pumpAndSettle();
        expect(find.text('这条记录等待证据核对。'), findsNothing);
        await tester.tap(find.byKey(const ValueKey('memoryStatus-review')));
        await tester.pumpAndSettle();
        expect(find.text('待核验 · 1'), findsOneWidget);
        expect(find.text('这条记录等待证据核对。'), findsOneWidget);
        expect(find.text('待核验或已到复核时间的内容，不能直接作为确定事实。'), findsOneWidget);
      } finally {
        await tester.pumpWidget(const SizedBox.shrink());
        model.dispose();
      }
    },
  );
  for (final width in [320.0, 1000.0]) {
    testWidgets(
      'call preferences work at width $width and persist validated time',
      (tester) async {
        SharedPreferences.setMockInitialValues({});
        await tester.binding.setSurfaceSize(Size(width, 900));
        tester.platformDispatcher.textScaleFactorTestValue = 1.5;
        final model = AppController()..health = {'ok': true};
        await model.loadPhoneCallLayout();
        try {
          await tester.pumpWidget(SumoerApp(model: model));
          await tester.tap(find.text('设置').last);
          await tester.pumpAndSettle();
          await tester.scrollUntilVisible(
            find.text('打断灵敏度'),
            220,
            scrollable: find
                .byWidgetPredicate(
                  (widget) =>
                      widget is Scrollable &&
                      widget.axisDirection == AxisDirection.down,
                )
                .last,
          );
          expect(find.text('打断灵敏度'), findsOneWidget);
          expect(find.text('灵敏'), findsOneWidget);
          expect(find.text('均衡'), findsOneWidget);
          expect(find.text('抗干扰'), findsOneWidget);
          await tester.ensureVisible(find.text('抗干扰'));
          await tester.pumpAndSettle();
          await tester.tap(find.text('抗干扰'));
          await tester.pumpAndSettle();
          expect(model.settings['interruptionSensitivity'], 'noiseResistant');
          await tester.scrollUntilVisible(
            find.byKey(const Key('autoEndMinutes')),
            200,
            scrollable: find
                .byWidgetPredicate(
                  (widget) =>
                      widget is Scrollable &&
                      widget.axisDirection == AxisDirection.down,
                )
                .last,
          );
          final input = find.byKey(const Key('autoEndMinutes'));
          await tester.enterText(input, '25');
          await tester.testTextInput.receiveAction(TextInputAction.done);
          await tester.pumpAndSettle();
          expect(model.settings['autoEndMinutes'], 25);
          final prefs = await SharedPreferences.getInstance();
          expect(prefs.getInt('autoEndMinutes'), 25);
          await tester.enterText(input, '0');
          await tester.testTextInput.receiveAction(TextInputAction.done);
          await tester.pumpAndSettle();
          expect(find.text('请输入1–120之间的整数分钟'), findsOneWidget);
          expect(model.settings['autoEndMinutes'], 25);
          expect(prefs.getInt('autoEndMinutes'), 25);
          await tester.enterText(input, '15');
          await tester.testTextInput.receiveAction(TextInputAction.done);
          await tester.pumpAndSettle();
          expect(model.settings['autoEndMinutes'], 15);
          await tester.enterText(input, '30');
          FocusManager.instance.primaryFocus?.unfocus();
          await tester.pumpAndSettle();
          expect(model.settings['autoEndMinutes'], 30);
          final toggle = find.byKey(const Key('autoEndEnabled'));
          await tester.ensureVisible(toggle);
          await tester.pumpAndSettle();
          await tester.tap(toggle);
          await tester.pumpAndSettle();
          expect(model.autoEnd, isFalse);
          expect(tester.widget<TextField>(input).enabled, isFalse);
          expect(prefs.getInt('autoEndMinutes'), 30);
          await tester.tap(toggle);
          await tester.pumpAndSettle();
          expect(model.autoEnd, isTrue);
          expect(tester.widget<TextField>(input).enabled, isTrue);
          expect(prefs.getInt('autoEndMinutes'), 30);
          expect(prefs.getString('interruptionSensitivity'), 'noiseResistant');
          expect(tester.takeException(), isNull);
        } finally {
          await tester.pumpWidget(const SizedBox.shrink());
          model.dispose();
          await tester.binding.setSurfaceSize(null);
          tester.platformDispatcher.clearTextScaleFactorTestValue();
        }
      },
    );
  }
}
