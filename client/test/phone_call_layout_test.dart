import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';

final transcript = find.byKey(const ValueKey('phone-transcript'));
ScrollController scroll(WidgetTester t) =>
    t.widget<ListView>(transcript).controller!;
Future<AppController> open(
  WidgetTester t, {
  Size size = const Size(390, 844),
  double scale = 1,
}) async {
  await t.binding.setSurfaceSize(size);
  final m = AppController()
    ..health = {'ok': true}
    ..callState = 'connected'
    ..sessionId = 'active-call'
    ..startedAt = DateTime.now().millisecondsSinceEpoch - 42000
    ..stage = '正在听'
    ..messages = List.generate(
      40,
      (i) => {'id': i, 'role': 'user', 'content': '第$i条对话，保留原本的阅读位置。'},
    );
  await t.pumpWidget(
    MaterialApp(
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(context)
            .copyWith(size: size, textScaler: TextScaler.linear(scale)),
        child: child!,
      ),
      home: AppShell(model: m),
    ),
  );
  await t.pumpAndSettle();
  addTearDown(() async {
    await t.pumpWidget(const SizedBox.shrink());
    m.dispose();
    await t.binding.setSurfaceSize(null);
  });
  return m;
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));
  testWidgets(
    'B and D switch during a call without touching call or audio state',
    (t) async {
      final m = await open(t);
      final started = m.startedAt, sleep = m.sleepMode;
      final cues = Map.of(m.cues);
      expect(find.text('对话优先'), findsOneWidget);
      expect(transcript, findsOneWidget);
      await t.tap(find.byTooltip('切换到枕边布局'));
      await t.pumpAndSettle();
      expect(find.text('枕边'), findsOneWidget);
      expect(find.text('展开最近对话'), findsOneWidget);
      expect(m.callState, 'connected');
      expect(m.sessionId, 'active-call');
      expect(m.startedAt, started);
      expect(m.sleepMode, sleep);
      expect(m.cues, cues);
      expect(m.messages.length, 40);
      await t.tap(find.text('展开最近对话'));
      await t.pumpAndSettle();
      expect(transcript, findsOneWidget);
      await t.tap(find.byTooltip('切换到对话优先布局'));
      await t.pumpAndSettle();
      expect(find.text('对话优先'), findsOneWidget);
      expect(m.calling, isTrue);
      expect(t.takeException(), isNull);
    },
  );
  testWidgets(
    'one attached transcript preserves exact position across layouts and tabs',
    (t) async {
      final m = await open(t);
      final controller = scroll(t);
      controller.jumpTo(500);
      await t.pumpAndSettle();
      final before = controller.offset;
      await t.tap(find.byTooltip('切换到枕边布局'));
      await t.pumpAndSettle();
      expect(controller.positions.length, 1);
      expect(controller.offset, before);
      await t.tap(find.text('展开最近对话'));
      await t.pumpAndSettle();
      expect(identical(scroll(t), controller), isTrue);
      expect(controller.offset, before);
      await t.tap(find.byTooltip('切换到对话优先布局'));
      await t.pumpAndSettle();
      expect(controller.offset, before);
      await t.tap(find.text('旧话'));
      await t.pumpAndSettle();
      m.stage = '正在搜索';
      m.update();
      await t.tap(find.text('通话'));
      await t.pumpAndSettle();
      expect(controller.positions.length, 1);
      expect(controller.offset, before);
      expect(t.takeException(), isNull);
    },
  );
  test(
    'layout selection persists locally across controller recreation',
    () async {
      final first = AppController();
      await first.loadPhoneCallLayout();
      expect(first.phoneCallLayout, PhoneCallLayout.conversation);
      await first.setPhoneCallLayout(PhoneCallLayout.bedside);
      first.dispose();
      final restored = AppController();
      await restored.loadPhoneCallLayout();
      expect(restored.phoneCallLayout, PhoneCallLayout.bedside);
      restored.dispose();
      SharedPreferences.setMockInitialValues({'phoneCallLayout': 'invalid'});
      final fallback = AppController();
      await fallback.loadPhoneCallLayout();
      expect(fallback.phoneCallLayout, PhoneCallLayout.conversation);
      fallback.dispose();
    },
  );
  testWidgets('320px phone and large text keep layouts and hangup visible', (
    t,
  ) async {
    await open(t, size: const Size(320, 568), scale: 1.8);
    expect(t.takeException(), isNull);
    expect(find.byTooltip('挂断通话').hitTestable(), findsOneWidget);
    await t.tap(find.byTooltip('切换到枕边布局'));
    await t.pumpAndSettle();
    expect(t.takeException(), isNull);
    expect(find.byTooltip('挂断通话').hitTestable(), findsOneWidget);
    await t.tap(find.text('展开最近对话'));
    await t.pumpAndSettle();
    expect(transcript.hitTestable(), findsOneWidget);
    expect(t.takeException(), isNull);
  });
  for (final size in [const Size(390, 844), const Size(320, 568)]) {
    testWidgets('B/D common chrome has identical bounds at $size', (t) async {
      await open(t, size: size, scale: size.width == 320 ? 1.8 : 1);
      final common = <Finder>[
        find.byType(AppBar),
        find.byKey(const ValueKey('phone-status-header')),
        find.byKey(const ValueKey('phone-layout-switch')),
        find.byKey(const ValueKey('phone-action-rail')),
        find.byKey(const ValueKey('phone-call-button')),
        find.byKey(const ValueKey('phone-sleep-button')),
        find.byType(NavigationBar),
        ...['通话', '旧话', '设置'].map(find.text),
      ];
      final bounds = common.map(t.getRect).toList();
      final rail = t.widget<Container>(common[3]).decoration;
      final scaffoldColor = t
          .widget<ColoredBox>(
            find
                .ancestor(of: common[1], matching: find.byType(ColoredBox))
                .first,
          )
          .color;
      for (final expand in [false, true]) {
        if (!expand) {
          await t.tap(common[2]);
        } else {
          await t.tap(find.text('展开最近对话'));
        }
        await t.pumpAndSettle();
        for (var i = 0; i < common.length; i++) {
          expect(t.getRect(common[i]), bounds[i], reason: 'common region $i');
        }
        expect(t.widget<Container>(common[3]).decoration, rail);
        expect(
          t
              .widget<ColoredBox>(
                find
                    .ancestor(of: common[1], matching: find.byType(ColoredBox))
                    .first,
              )
              .color,
          scaffoldColor,
        );
        expect(common[4].hitTestable(), findsOneWidget);
        expect(common[5].hitTestable(), findsOneWidget);
        expect(t.takeException(), isNull);
      }
    });
  }
  testWidgets(
    'wide desktop retains original call layout for either preference',
    (t) async {
      final m = await open(t, size: const Size(1200, 900));
      await m.setPhoneCallLayout(PhoneCallLayout.bedside);
      await t.pumpAndSettle();
      expect(
        MediaQuery.sizeOf(t.element(find.byType(AppShell))),
        const Size(1200, 900),
      );
      expect(find.text('此刻'), findsOneWidget);
      expect(find.text('最近的对话'), findsOneWidget);
      expect(find.byTooltip('切换到对话优先布局'), findsNothing);
      expect(find.byTooltip('睡前模式'), findsOneWidget);
      expect(transcript, findsNothing);
      expect(t.takeException(), isNull);
    },
  );
}
