import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';

final historyList = find.byKey(const ValueKey('history-list'));
ScrollPosition historyPosition(WidgetTester t) => t
    .state<ScrollableState>(
      find.descendant(of: historyList, matching: find.byType(Scrollable)).first,
    )
    .position;
Map<String, dynamic> turn(int id) => {
  'id': id,
  'role': id.isEven ? 'user' : 'assistant',
  'content': '对话 $id ${'不同长度的正文。' * (id % 5 + 1)}',
};

class HistoryModel extends AppController {
  @override
  Future<void> refreshAll() async {
    history = List.generate(20, (i) => turn(i + 61));
    historyTotal = 80;
    update();
  }

  @override
  Future<void> loadOlder() async {
    history = [for (var i = 1; i <= 60; i++) turn(i), ...history];
    historyMore = false;
    update();
  }
}

void main() {
  for (final size in [const Size(390, 844), const Size(1280, 900)]) {
    testWidgets('history newest, stable anchor and latest on $size', (t) async {
      await t.binding.setSurfaceSize(size);
      final m = HistoryModel()
        ..health = {'ok': true}
        ..history = List.generate(40, (i) => turn(i + 31))
        ..historyTotal = 70
        ..historyMore = true;
      addTearDown(() async {
        await t.pumpWidget(const SizedBox.shrink());
        m.dispose();
        await t.binding.setSurfaceSize(null);
      });
      await t.pumpWidget(SumoerApp(model: m));
      await t.pumpAndSettle();
      await t.tap(find.text('旧话').last);
      await t.pumpAndSettle();
      expect(find.byKey(const ValueKey('history-turn-70')), findsOneWidget);
      expect(historyPosition(t).pixels, 0);
      await t.drag(historyList, const Offset(0, -550));
      await t.pumpAndSettle();
      final visible = find.byWidgetPredicate(
        (w) =>
            w.key is ValueKey<String> &&
            (w.key! as ValueKey<String>).value.startsWith('history-turn-'),
      );
      final anchor = visible.evaluate().map((e) => e.widget.key!).firstWhere((
        key,
      ) {
        final y = t.getTopLeft(find.byKey(key)).dy;
        return y > 210 && y < size.height - 180;
      });
      final y = t.getTopLeft(find.byKey(anchor)).dy;
      for (var i = 0; i < 5; i++) {
        m.stage = '正在听 $i';
        m.update();
      }
      await t.pumpAndSettle();
      expect(t.getTopLeft(find.byKey(anchor)).dy, closeTo(y, 1));
      for (final tab in ['记忆', '设置', '通话']) {
        await t.tap(find.text(tab).last);
        await t.pumpAndSettle();
        await t.tap(find.text('旧话').last);
        await t.pumpAndSettle();
        expect(t.getTopLeft(find.byKey(anchor)).dy, closeTo(y, 1));
      }
      m.history = [...m.history, turn(71)];
      m.historyTotal = 71;
      m.update();
      await t.pumpAndSettle();
      expect(t.getTopLeft(find.byKey(anchor)).dy, closeTo(y, 1));
      await t.tap(find.byTooltip('刷新').last);
      await t.pumpAndSettle();
      expect(t.getTopLeft(find.byKey(anchor)).dy, closeTo(y, 1));
      await t.tap(find.text('回到最新'));
      await t.pumpAndSettle();
      expect(historyPosition(t).pixels, 0);
      expect(find.byKey(const ValueKey('history-turn-80')), findsOneWidget);
      expect(
        t.getTopLeft(find.byKey(const ValueKey('history-turn-80'))).dy,
        lessThan(
          t.getTopLeft(find.byKey(const ValueKey('history-turn-79'))).dy,
        ),
      );
      await t.scrollUntilVisible(
        find.text('更早的对话'),
        500,
        scrollable: find
            .descendant(of: historyList, matching: find.byType(Scrollable))
            .first,
      );
      await t.pumpAndSettle();
      final offset = historyPosition(t).pixels;
      final oldestY = t
          .getTopLeft(find.byKey(const ValueKey('history-turn-61')))
          .dy;
      await t.tap(find.text('更早的对话'));
      await t.pumpAndSettle();
      expect(historyPosition(t).pixels, closeTo(offset, 1));
      expect(
        t.getTopLeft(find.byKey(const ValueKey('history-turn-61'))).dy,
        closeTo(oldestY, 1),
      );
      historyPosition(t).jumpTo(0);
      await t.pumpAndSettle();
      m.history = [...m.history, turn(81)];
      m.update();
      await t.pumpAndSettle();
      expect(find.byKey(const ValueKey('history-turn-81')), findsOneWidget);
      expect(t.takeException(), isNull);
    });
  }
}
