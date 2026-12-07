import 'dart:convert';
import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('an older in-flight read cannot replace a successful save', () async {
    final oldRead = Completer<http.Response>();
    final model =
        AppController(
            api: SumoerApi(
              origin: Uri.parse('https://example.test'),
              token: 'test',
              client: MockClient((request) async {
                if (request.method == 'GET') return oldRead.future;
                final operation = jsonDecode(request.body)['operation'];
                return http.Response(
                  jsonEncode({
                    'operationId': operation['operationId'],
                    'status': 'applied',
                    'record': {'content': operation['content']},
                  }),
                  200,
                );
              }),
            ),
          )
          ..health = {
            'ok': true,
            'dataIdentity': 'identity',
            'instance': {'storeId': 'store'},
          };
    final read = model.refreshPersona();
    expect(await model.savePersona('saved', baseContent: 'old'), isTrue);
    oldRead.complete(http.Response(jsonEncode({'content': 'old'}), 200));
    await read;
    expect(model.persona, 'saved');
    model.dispose();
  });
  test(
    'editor source rejects changed identity before any save request',
    () async {
      var requests = 0;
      final model = AppController(
        api: SumoerApi(
          origin: Uri.parse('https://example.test'),
          token: 'test',
          client: MockClient((_) async {
            requests++;
            return http.Response('{}', 200);
          }),
        ),
      )..health = {'ok': true, 'dataIdentity': 'old'};
      final source = model.personaEditSource;
      model.health = {'ok': true, 'dataIdentity': 'new'};
      expect(
        await model.savePersona(
          '草稿',
          expectedSource: source,
          baseContent: '旧值',
        ),
        isFalse,
      );
      expect(requests, 0);
      expect(model.error, contains('连接已更换'));
      model.dispose();
    },
  );
  test(
    'late persona read cannot populate a changed connection identity',
    () async {
      final pending = Completer<http.Response>();
      final model =
          AppController(
              api: SumoerApi(
                origin: Uri.parse('https://example.test'),
                token: 'test',
                client: MockClient((_) => pending.future),
              ),
            )
            ..health = {'ok': true, 'dataIdentity': 'old'}
            ..persona = '当前';
      final request = model.refreshPersona();
      model.health = {'ok': true, 'dataIdentity': 'new'};
      pending.complete(http.Response('{"content":"stale"}', 200));
      expect(await request, isFalse);
      expect(model.persona, '当前');
      model.dispose();
    },
  );
  test(
    'persona refresh succeeds independently of failed memory listing',
    () async {
      final model =
          AppController(
              api: SumoerApi(
                origin: Uri.parse('https://example.test'),
                token: 'test',
                client: MockClient(
                  (r) async => r.url.path == '/api/persona'
                      ? http.Response(
                          jsonEncode({'content': '当前服务器人设'}),
                          200,
                          headers: {
                            'content-type': 'application/json; charset=utf-8',
                          },
                        )
                      : http.Response('unavailable', 503),
                ),
              ),
            )
            ..health = {'ok': true, 'dataIdentity': 'identity'}
            ..persona = '旧人设';
      await model.refreshAll();
      expect(model.persona, '当前服务器人设');
      model.dispose();
    },
  );
  test(
    'online persona save uses CAS and retains stale draft on conflict',
    () async {
      final requests = <http.Request>[];
      final model =
          AppController(
              api: SumoerApi(
                origin: Uri.parse('https://example.test'),
                token: 'test',
                client: MockClient((r) async {
                  requests.add(r);
                  return http.Response(jsonEncode({'status': 'conflict'}), 200);
                }),
              ),
            )
            ..health = {
              'ok': true,
              'dataIdentity': 'identity',
              'instance': {'storeId': 'store'},
            }
            ..persona = '原人设';
      expect(await model.savePersona('编辑草稿', baseContent: '原人设'), isFalse);
      expect(requests.single.url.path, '/api/memory-sync/operations');
      expect(model.persona, '原人设');
      expect(model.error, contains('草稿'));
      model.dispose();
    },
  );
}
