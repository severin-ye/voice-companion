import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:sumoer/data/sumoer_api.dart';

void main() {
  const token = 'test-only-instance-token';
  final origin = Uri.parse('https://sumoer.example');

  test('owned client recovers a reset using a new native connection', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    var attempts = 0;
    final ports = <int>[];
    final subscription = server.listen((request) async {
      attempts++;
      ports.add(request.connectionInfo!.remotePort);
      if (attempts == 1) {
        final socket = await request.response.detachSocket(writeHeaders: false);
        socket.destroy();
      } else {
        request.response.write('{"ok":true}');
        await request.response.close();
      }
    });
    final api = SumoerApi(
      origin: Uri.parse('http://127.0.0.1:${server.port}'),
      token: token,
      allowLoopbackHttp: true,
    );
    try {
      expect(await api.health(), {'ok': true});
      expect(attempts, 2);
      expect(ports[0], isNot(ports[1]));
    } finally {
      api.close();
      await subscription.cancel();
      await server.close(force: true);
    }
  });

  test(
    'GET reset retries once without replaying writes or closed clients',
    () async {
      for (final method in ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        var attempts = 0;
        final requests = <http.Request>[];
        final api = SumoerApi(
          origin: origin,
          token: token,
          client: MockClient((request) async {
            requests.add(request);
            attempts++;
            if (attempts == 1) {
              throw const SocketException('reset private endpoint');
            }
            expect(request.followRedirects, isFalse);
            expect(request.headers['X-Sumoer-Access'], token);
            return http.Response('{"ok":true}', 200);
          }),
        );
        if (method == 'GET') {
          expect(await api.request('/api/health'), {'ok': true});
          expect(attempts, 2);
          expect(identical(requests[0], requests[1]), isFalse);
        } else {
          await expectLater(
            api.request('/api/sessions/test/end', method: method, body: {}),
            throwsA(isA<SumoerApiException>()),
          );
          expect(attempts, 1);
        }
        api.close();
        await expectLater(api.health(), throwsStateError);
      }
    },
  );

  test('GET response body reset is bounded and sanitized', () async {
    var attempts = 0;
    final api = SumoerApi(
      origin: origin,
      token: token,
      client: _ResetBodyClient(() => attempts++),
    );
    await expectLater(
      api.health(),
      throwsA(
        isA<SumoerApiException>().having(
          (e) => e.message,
          'safe message',
          isNot(contains('private')),
        ),
      ),
    );
    expect(attempts, 2);
    api.close();
  });

  test('close during failed read prevents retry and reopen', () async {
    var attempts = 0;
    final started = Completer<void>();
    final failed = Completer<http.Response>();
    final api = SumoerApi(
      origin: origin,
      token: token,
      client: MockClient((_) {
        attempts++;
        started.complete();
        return failed.future;
      }),
    );
    final pending = api.health();
    await started.future;
    api.close();
    failed.completeError(const SocketException('reset'));
    await expectLater(pending, throwsStateError);
    expect(attempts, 1);
  });

  test('authentication and malformed responses are not replayed', () async {
    for (final response in [
      http.Response('{"error":"denied"}', 401),
      http.Response('bad', 200),
    ]) {
      var attempts = 0;
      final api = SumoerApi(
        origin: origin,
        token: token,
        client: MockClient((_) async {
          attempts++;
          return response;
        }),
      );
      await expectLater(api.health(), throwsA(isA<SumoerApiException>()));
      expect(attempts, 1);
      api.close();
    }
  });

  test(
    'origin and path boundaries prevent credentials leaving service',
    () async {
      for (final value in [
        'http://sumoer.example',
        'https://user:secret@sumoer.example',
        'https://sumoer.example/api',
        'https://sumoer.example?token=secret',
        'https://sumoer.example#secret',
        'file:///tmp/service',
      ]) {
        expect(
          () => SumoerApi(origin: Uri.parse(value), token: token),
          throwsArgumentError,
        );
      }
      expect(
        () =>
            SumoerApi(origin: Uri.parse('http://127.0.0.1:3000'), token: token),
        throwsArgumentError,
      );
      final local = SumoerApi(
        origin: Uri.parse('http://127.0.0.1:3000'),
        token: token,
        allowLoopbackHttp: true,
      );
      local.close();
      final api = SumoerApi(
        origin: origin,
        token: token,
        client: MockClient((_) async {
          fail('unsafe paths must not reach transport');
        }),
      );
      for (final path in [
        'https://evil.example/api/health',
        '//evil.example/api/health',
        '/api/../other',
        '/api/%2e%2e/other',
        '/api/%2F%2Fevil.example',
        '/api/health#secret',
        '/api/health?token=secret',
        '/outside',
      ]) {
        await expectLater(api.request(path), throwsArgumentError);
      }
      api.close();
    },
  );

  test(
    'auth header, no redirects, JSON bodies and matching API routes',
    () async {
      final seen = <http.Request>[];
      final api = SumoerApi(
        origin: origin,
        token: token,
        client: MockClient((request) async {
          seen.add(request);
          expect(request.headers['X-Sumoer-Access'], token);
          expect(request.url.origin, origin.origin);
          expect(request.url.toString(), isNot(contains(token)));
          expect(request.followRedirects, isFalse);
          return http.Response('{"ok":true}', 200);
        }),
      );
      await api.health();
      await api.history(limit: 30, beforeId: 12);
      await api.updatePersona('新的设定');
      await api.updateMemory('abc', {'title': '标题', 'content': '内容'});
      await api.endSession('session 1', reason: 'silence');
      expect(seen.map((r) => r.method), ['GET', 'GET', 'PUT', 'PATCH', 'POST']);
      expect(seen[1].url.queryParameters, {'limit': '30', 'beforeId': '12'});
      expect(jsonDecode(seen[2].body), {'content': '新的设定'});
      expect(seen[4].url.pathSegments, ['api', 'sessions', 'session 1', 'end']);
      api.close();
    },
  );

  test('pair returns cookie header for native voice, without cookie attributes', () async {
    final api = SumoerApi(
      origin: origin,
      token: token,
      client: MockClient((request) async {
        expect(request.url.path, '/api/access');
        expect(request.method, 'POST');
        expect(jsonDecode(request.body), {'token': token});
        return http.Response(
          '{"ok":true}',
          200,
          headers: {
            'set-cookie':
                'sumoer_access_3000=$token; Path=/; HttpOnly; SameSite=Strict',
          },
        );
      }),
    );
    expect(await api.pair(), 'sumoer_access_3000=$token');
    api.close();
  });

  test('HTTP errors do not reflect credential-bearing server bodies', () async {
    final api = SumoerApi(
      origin: origin,
      token: token,
      client: MockClient((_) async => http.Response('{"error":"$token"}', 401)),
    );
    try {
      await api.health();
      fail('must reject');
    } on SumoerApiException catch (error) {
      expect(error.statusCode, 401);
      expect(error.toString(), isNot(contains(token)));
    }
    api.close();
  });

  test(
    'NDJSON decodes split UTF8, several events and final unterminated line',
    () async {
      final wire = utf8.encode(
        '{"type":"delta","delta":"你好"}\n'
        '{"type":"status","stage":"search"}\r\n{"type":"done","text":"你好"}',
      );
      final events = await decodeChatEvents(
        Stream.fromIterable(wire.map((byte) => [byte])),
      ).toList();
      expect(events.map((e) => e['type']), ['delta', 'status', 'done']);
      expect(events.first['delta'], '你好');
    },
  );

  test(
    'SSE joins data lines, ignores metadata, handles split UTF8 and EOF',
    () async {
      final wire = utf8.encode(
        ': heartbeat\r\nevent: chat\r\n'
        'data: {"type":"delta",\r\ndata: "delta":"早上好"}\r\n\r\n'
        'data: {"type":"done"}',
      );
      final events = await decodeChatEvents(
        Stream.fromIterable(wire.map((byte) => [byte])),
        sse: true,
      ).toList();
      expect(events.first['delta'], '早上好');
      expect(events.last['type'], 'done');
    },
  );

  test(
    'server error event is preserved and premature or invalid EOF fails',
    () async {
      final errorEvents = await decodeChatEvents(
        Stream.value(utf8.encode('{"type":"error","message":"生成失败"}\n')),
      ).toList();
      expect(errorEvents.single['message'], '生成失败');
      await expectLater(
        decodeChatEvents(
          Stream.value(utf8.encode('{"type":"delta","delta":"partial"}\n')),
        ).toList(),
        throwsA(isA<SumoerApiException>()),
      );
      await expectLater(
        decodeChatEvents(Stream.value(utf8.encode('{bad}\n'))).toList(),
        throwsFormatException,
      );
    },
  );

  test(
    'chat cancellation cancels response without closing injected client',
    () async {
      final response = StreamController<List<int>>();
      var cancelled = false;
      response.onCancel = () {
        cancelled = true;
      };
      final client = _StreamClient(response.stream);
      final api = SumoerApi(origin: origin, token: token, client: client);
      final subscription = api.chatStream({'text': '你好'}).listen((_) {});
      await client.sent.future;
      await Future<void>.delayed(Duration.zero);
      await subscription.cancel();
      expect(cancelled, isTrue);
      expect(client.closed, isFalse);
      api.close();
      expect(client.closed, isFalse);
      await response.close();
    },
  );
}

class _ResetBodyClient extends http.BaseClient {
  _ResetBodyClient(this.onSend);
  final void Function() onSend;
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    onSend();
    return http.StreamedResponse(
      Stream<List<int>>.error(const SocketException('reset private endpoint')),
      200,
    );
  }
}

class _StreamClient extends http.BaseClient {
  _StreamClient(this.stream);
  final Stream<List<int>> stream;
  final sent = Completer<void>();
  bool closed = false;
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    sent.complete();
    return http.StreamedResponse(
      stream,
      200,
      headers: {'content-type': 'application/x-ndjson'},
    );
  }

  @override
  void close() {
    closed = true;
  }
}
