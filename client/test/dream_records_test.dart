import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/data/sumoer_api.dart';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/widgets/companion_icons.dart';

class DelayedDreams extends AppController {
  final pending = Completer<void>();
  int requests = 0;
  @override
  Future<void> refreshDreams() {
    requests++;
    return pending.future;
  }
}

void main() {
  testWidgets('phone uses pillow for bedside and journal for dreams', (t) async {
    await t.binding.setSurfaceSize(const Size(390, 844));
    final model = AppController()..health = {'ok': true};
    try {
      await t.pumpWidget(SumoerApp(model: model));
      final layout = t.widget<IconButton>(find.byWidgetPredicate(
        (w) => w is IconButton && w.tooltip == '切换到枕边布局',
      ));
      final dream = t.widget<IconButton>(find.byWidgetPredicate(
        (w) => w is IconButton && w.tooltip == '梦境记录',
      ));
      expect(layout.icon, isA<CompanionIcon>());
      expect((layout.icon as CompanionIcon).symbol, CompanionSymbol.pillow);
      expect((dream.icon as CompanionIcon).symbol, CompanionSymbol.dreamJournal);
      expect(find.byIcon(Icons.bedtime_outlined), findsNothing);
    } finally {
      await t.pumpWidget(const SizedBox());
      model.dispose();
      await t.binding.setSurfaceSize(null);
    }
  });
  test(
    'singleflight preserves cached records on failure and retry succeeds',
    () async {
      final first = Completer<http.Response>();
      var calls = 0;
      final model =
          AppController(
              apiClient: SumoerApi(
                origin: Uri.parse('https://example.test'),
                token: 'test',
                client: MockClient((_) {
                  calls++;
                  return calls == 1
                      ? first.future
                      : Future.value(http.Response('{"dreams":[]}', 200));
                }),
              ),
            )
            ..dreams = [
              {'startedAt': 'cached'},
            ];
      final a = model.refreshDreams();
      final b = model.refreshDreams();
      expect(identical(a, b), isTrue);
      await Future<void>.delayed(Duration.zero);
      expect(calls, 1);
      first.complete(http.Response('outage', 503));
      await a;
      expect(model.dreams.single['startedAt'], 'cached');
      expect(model.dreamsError, isNotNull);
      expect(model.error, isNull);
      await model.refreshDreams();
      expect(calls, 2);
      expect(model.dreamsError, isNull);
      expect(model.dreams, isEmpty);
      model.dispose();
    },
  );
  test('old dataIdentity and disposed requests never write records', () async {
    final pending = Completer<http.Response>();
    final model = AppController(
      apiClient: SumoerApi(
        origin: Uri.parse('https://example.test'),
        token: 'test',
        client: MockClient((_) => pending.future),
      ),
    )..health = {'dataIdentity': 'old'};
    final request = model.refreshDreams();
    model.health = {'dataIdentity': 'new'};
    pending.complete(
      http.Response(
        jsonEncode({
          'dreams': [
            {'startedAt': 'old'},
          ],
        }),
        200,
      ),
    );
    await request;
    expect(model.dreams, isEmpty);
    model.dispose();
    await model.refreshDreams();
  });
  testWidgets('immediate cached sheet, ten taps, close pending and reopen', (
    t,
  ) async {
    final model = DelayedDreams()
      ..dreams = [
        {'startedAt': 'cached dream', 'events': []},
      ];
    await t.pumpWidget(MaterialApp(home: AppShell(model: model)));
    final button = t.widget<IconButton>(
      find.byWidgetPredicate((w) => w is IconButton && w.tooltip == '梦境记录'),
    );
    for (var i = 0; i < 10; i++) {
      button.onPressed!();
    }
    await t.pump();
    await t.pump(const Duration(milliseconds: 350));
    expect(find.text('cached dream'), findsOneWidget);
    expect(find.byType(BottomSheet), findsOneWidget);
    expect(model.requests, 1);
    Navigator.of(t.element(find.text('cached dream'))).pop();
    await t.pumpAndSettle();
    model.pending.complete();
    await t.pumpAndSettle();
    expect(find.byType(BottomSheet), findsNothing);
    button.onPressed!();
    await t.pumpAndSettle();
    expect(find.byType(BottomSheet), findsOneWidget);
    await t.pumpWidget(const SizedBox());
    model.dispose();
  });
}
