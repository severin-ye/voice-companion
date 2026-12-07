import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';

final transcript = find.byWidgetPredicate(
  (w) => w is ListView && w.controller != null,
);
ScrollPosition position(WidgetTester t) =>
    t.widget<ListView>(transcript).controller!.position;
Future<AppController> open(WidgetTester t, {bool seed = true}) async {
  await t.binding.setSurfaceSize(const Size(390, 844));
  final m = AppController()
    ..health = {'ok': true}
    ..callState = 'connected';
  if (seed) {
    m.messages = List.generate(
      30,
      (i) => <String, dynamic>{
        'id': '$i',
        'role': i.isEven ? 'user' : 'assistant',
        'content': '第 $i 条对话，保留阅读位置。',
      },
    );
  }
  addTearDown(() async {
    await t.pumpWidget(const SizedBox.shrink());
    m.dispose();
    await t.binding.setSurfaceSize(null);
  });
  await t.pumpWidget(SumoerApp(model: m));
  await t.pumpAndSettle();
  return m;
}

Future<void> bottom(WidgetTester t) async {
  for (var i = 0; i < 5; i++) {
    position(t).jumpTo(position(t).maxScrollExtent);
    await t.pumpAndSettle();
  }
}

void main() {
  testWidgets('touch reading survives call status and timer refreshes', (
    t,
  ) async {
    final m = await open(t);
    await bottom(t);
    await t.drag(transcript, const Offset(0, 190));
    await t.pumpAndSettle();
    final before = position(t).pixels;
    expect(position(t).extentAfter, greaterThan(100));
    for (var i = 0; i < 3; i++) {
      m.stage = '正在听 $i';
      m.update();
      await t.pump(const Duration(seconds: 1));
    }
    await t.pumpAndSettle();
    expect(position(t).pixels, closeTo(before, 1));
  });
  testWidgets('wheel reading survives unchanged notifications', (t) async {
    final m = await open(t);
    await bottom(t);
    await t.sendEventToBinding(
      PointerScrollEvent(
        position: t.getCenter(transcript),
        scrollDelta: const Offset(0, -200),
      ),
    );
    await t.pumpAndSettle();
    final before = position(t).pixels;
    expect(position(t).extentAfter, greaterThan(100));
    m.update();
    await t.pumpAndSettle();
    expect(position(t).pixels, closeTo(before, 1));
  });
  testWidgets('streaming and new turns respect reading then resume at bottom', (
    t,
  ) async {
    final m = await open(t);
    await bottom(t);
    await t.drag(transcript, const Offset(0, 220));
    await t.pumpAndSettle();
    final before = position(t).pixels;
    m.messages.last['content'] = '流式回复更新\n' * 10;
    m.update();
    await t.pumpAndSettle();
    expect(position(t).pixels, closeTo(before, 1));
    m.messages = [
      ...m.messages,
      {'id': 'new', 'role': 'user', 'content': '新增一轮'},
    ];
    m.update();
    await t.pumpAndSettle();
    expect(position(t).pixels, closeTo(before, 1));
    await t.drag(transcript, const Offset(0, -2000));
    await t.pumpAndSettle();
    expect(position(t).extentAfter, closeTo(0, 1));
    m.messages.last['content'] = '回到底部后继续跟随\n' * 5;
    m.update();
    await t.pumpAndSettle();
    expect(position(t).extentAfter, closeTo(0, 1));
  });
  testWidgets(
    'loaded history and new replies follow without status animations',
    (t) async {
      final m = await open(t, seed: false);
      m.messages = List.generate(
        12,
        (i) => <String, dynamic>{
          'id': '$i',
          'role': 'user',
          'content': '第 $i 条历史',
        },
      );
      m.update();
      await t.pumpAndSettle();
      expect(position(t).extentAfter, closeTo(0, 1));
      m.messages = [
        ...m.messages,
        {'id': 'next', 'role': 'assistant', 'content': '新的回复\n第二行'},
      ];
      m.update();
      await t.pumpAndSettle();
      expect(position(t).extentAfter, closeTo(0, 1));
      m.update();
      await t.pump();
      expect(position(t).isScrollingNotifier.value, isFalse);
    },
  );
}
