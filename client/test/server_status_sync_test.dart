import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(
        const MethodChannel('sumoer/lifecycle'),
        (_) async => true,
      );
  test('a late enabled poll cannot reopen hosting after switching back to native mode', () async {
    final pendingStatus = Completer<http.Response>();
    final model = AppController(
      api: SumoerApi(
        origin: Uri.parse('http://127.0.0.1:8787'),
        token: 'test',
        allowLoopbackHttp: true,
        client: MockClient((request) async {
          if (request.url.path == '/api/lan-host' && request.method == 'GET') {
            return pendingStatus.future;
          }
          return http.Response(
            jsonEncode(
              request.url.path == '/api/lan-host'
                  ? {'enabled': false, 'credentials': []}
                  : {'turns': [], 'total': 0},
            ),
            200,
          );
        }),
      ),
    );
    model.lanHost = {'enabled': true};
    try {
      final polling = model.refreshLanHost();
      await Future<void>.delayed(Duration.zero);
      expect(await model.setServerMode(false), isTrue);
      pendingStatus.complete(
        http.Response('{"enabled":true,"phoneConnected":true}', 200),
      );
      await polling;
      expect(model.hosting, isFalse);
      expect(model.lanHost['phoneConnected'], isNot(true));
    } finally {
      if (!pendingStatus.isCompleted) {
        pendingStatus.complete(http.Response('{"enabled":false}', 200));
      }
      model.dispose();
    }
  });
  test(
    'server refresh fills a gap larger than the recent conversation window',
    () async {
      final rows = List.generate(
        240,
        (index) => <String, dynamic>{
          'id': index + 1,
          'content': 'turn ${index + 1}',
        },
      );
      final model = AppController(
        api: SumoerApi(
          origin: Uri.parse('http://127.0.0.1:8787'),
          token: 'test',
          allowLoopbackHttp: true,
          client: MockClient((request) async {
            if (request.url.path == '/api/lan-host') {
              return http.Response('{"enabled":true}', 200);
            }
            final before = int.tryParse(
              request.url.queryParameters['beforeId'] ?? '',
            );
            final limit = int.parse(request.url.queryParameters['limit']!);
            final eligible = rows
                .where((row) => before == null || (row['id'] as int) < before)
                .toList();
            final page = eligible
                .skip((eligible.length - limit).clamp(0, eligible.length))
                .toList();
            return http.Response(
              jsonEncode({
                'turns': page,
                'total': rows.length,
                'hasMore': eligible.length > page.length,
                'nextBeforeId': page.first['id'],
              }),
              200,
            );
          }),
        ),
      );
      model.lanHost = {'enabled': true};
      model.history = List.of(rows.take(200));
      model.historyCursor = 1;
      try {
        await model.refreshLanHost();
        expect(
          model.history.map((row) => row['id']),
          List.generate(240, (index) => index + 1),
        );
        expect(model.messages.length, 20);
        expect(model.historyCursor, 1);
      } finally {
        model.dispose();
      }
    },
  );
  test('server polling reads phone dialogue from the shared service without losing older history', () async {
    final paths = <String>[];
    final model = AppController(
      api: SumoerApi(
        origin: Uri.parse('http://127.0.0.1:8787'),
        token: 'test',
        allowLoopbackHttp: true,
        client: MockClient((request) async {
          paths.add(request.url.path);
          return http.Response(
            jsonEncode(
              request.url.path == '/api/lan-host'
                  ? {
                      'enabled': true,
                      'phoneConnected': true,
                      'callState': 'active',
                      'sessions': [
                        {'id': 'phone', 'connected': true},
                      ],
                      'credentials': [],
                    }
                  : {
                      'turns': [
                        {'id': 2, 'role': 'user', 'content': 'phone words'},
                        {'id': 3, 'role': 'assistant', 'content': 'reply'},
                      ],
                      'total': 3,
                    },
            ),
            200,
          );
        }),
      ),
    )..health = {'ok': true};
    model.lanHost = {'enabled': true};
    model.history = [
      {'id': 1, 'content': 'older'},
    ];
    model.messages = [
      {'id': 1, 'content': 'older'},
    ];
    try {
      await model.refreshLanHost();
      expect(paths, contains('/api/history'));
      expect(model.messages.last['content'], 'reply');
      expect(model.history.map((row) => row['id']), [1, 2, 3]);
      expect(model.historyTotal, 3);
      expect(
        model.calling,
        isFalse,
        reason: 'A remote call must not open local audio',
      );
      expect(model.sessionId, isNull);
    } finally {
      model.dispose();
    }
  });

  test('overlapping status refreshes share one request', () async {
    final gate = Completer<http.Response>();
    var requests = 0;
    final model = AppController(
      api: SumoerApi(
        origin: Uri.parse('http://127.0.0.1:8787'),
        token: 'test',
        allowLoopbackHttp: true,
        client: MockClient((request) {
          requests++;
          return gate.future;
        }),
      ),
    );
    try {
      final first = model.refreshLanHost();
      final second = model.refreshLanHost();
      await Future<void>.delayed(Duration.zero);
      expect(requests, 1);
      gate.complete(http.Response('{"enabled":false}', 200));
      await Future.wait([first, second]);
    } finally {
      if (!gate.isCompleted) {
        gate.complete(http.Response('{"enabled":false}', 200));
      }
      model.dispose();
    }
  });

  test(
    'a failed refresh retains dialogue without claiming a fresh phone state',
    () async {
      final model = AppController(
        api: SumoerApi(
          origin: Uri.parse('http://127.0.0.1:8787'),
          token: 'test',
          allowLoopbackHttp: true,
          client: MockClient((_) async => http.Response('{}', 503)),
        ),
      );
      model.lanHost = {'enabled': true, 'phoneConnected': true};
      model.messages = [
        {'id': 1, 'content': 'existing'},
      ];
      try {
        await model.refreshLanHost();
        expect(model.serverStatusStale, isTrue);
        expect(model.messages.single['content'], 'existing');
        expect(model.calling, isFalse);
      } finally {
        model.dispose();
      }
    },
  );
}
