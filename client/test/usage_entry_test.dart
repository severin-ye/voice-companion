import 'dart:convert';
import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';

void main() {
  test(
    'usage opens only current origin with a fresh short ticket and header auth',
    () async {
      var requests = 0;
      final model = AppController(
        api: SumoerApi(
          origin: Uri.parse('https://saved.test'),
          token: 'private-access',
          client: MockClient((r) async {
            expect(r.url.toString(), 'https://saved.test/api/usage/open');
            expect(r.method, 'POST');
            expect(r.headers['X-Sumoer-Access'], 'private-access');
            requests++;
            return http.Response(
              jsonEncode({
                'ticket': 'short-ticket-$requests',
                'expiresAt': DateTime.now()
                    .toUtc()
                    .add(const Duration(seconds: 60))
                    .toIso8601String(),
              }),
              200,
            );
          }),
        ),
      )..health = {'ok': true};
      final opened = <Uri>[];
      Future<bool> launch(Uri uri) async {
        opened.add(uri);
        return true;
      }

      expect(await model.openUsageDashboard(launch), isTrue);
      expect(await model.openUsageDashboard(launch), isTrue);
      expect(
        opened.first.toString(),
        'https://saved.test/usage/#ticket=short-ticket-1',
      );
      expect(opened.last.fragment, 'ticket=short-ticket-2');
      expect(opened.join(), isNot(contains('private-access')));
      model.dispose();
    },
  );
  test('expired ticket never launches and can be retried', () async {
    final model = AppController(
      api: SumoerApi(
        origin: Uri.parse('https://saved.test'),
        token: 'private-access',
        client: MockClient(
          (_) async => http.Response(
            jsonEncode({
              'ticket': 'expired-ticket',
              'expiresAt': '2000-01-01T00:00:00Z',
            }),
            200,
          ),
        ),
      ),
    )..health = {'ok': true};
    var launches = 0;
    expect(
      await model.openUsageDashboard((_) async {
        launches++;
        return true;
      }),
      isFalse,
    );
    expect(launches, 0);
    expect(model.error, contains('费用看板'));
    expect(model.error, isNot(contains('expired-ticket')));
    model.dispose();
  });
  test(
    'late usage ticket after endpoint switch never opens old origin',
    () async {
      final pending = Completer<http.Response>();
      final model = AppController(
        api: SumoerApi(
          origin: Uri.parse('https://old.test'),
          token: 'private',
          client: MockClient((_) => pending.future),
        ),
        apiFactory: (u, t, p, port) => SumoerApi(
          origin: u,
          token: t,
          client: MockClient(
            (r) async => http.Response(
              '{"ok":true,"turns":[],"memories":[],"dreams":[]}',
              200,
            ),
          ),
        ),
      )..health = {'ok': true};
      var launches = 0;
      final opening = model.openUsageDashboard((_) async {
        launches++;
        return true;
      });
      await Future<void>.delayed(Duration.zero);
      expect(
        await model.connect('https://new.test', 'private', persist: false),
        isTrue,
      );
      pending.complete(
        http.Response(
          jsonEncode({
            'ticket': 'late-ticket',
            'expiresAt': DateTime.now()
                .add(const Duration(seconds: 60))
                .toIso8601String(),
          }),
          200,
        ),
      );
      expect(await opening, isFalse);
      expect(launches, 0);
      model.dispose();
    },
  );
}
