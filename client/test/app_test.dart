import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/voice/call_transport.dart';

class _BackgroundCall extends CallTransport {
  final stream = StreamController<Map<String, dynamic>>.broadcast();
  @override
  Stream<Map<String, dynamic>> get events => stream.stream;
  @override
  Future<Map<String, dynamic>> attach() async => {
    'state': 'connected',
    'sessionId': 'background',
    'config': {'url': 'wss://example.test/api/voice'},
  };
  @override
  Future<void> stop({String reason = 'manual'}) async {
    stream.add({'event': 'state', 'state': 'closed'});
  }

  @override
  Future<void> dispose() => stream.close();
  @override
  Future<void> start(Map<String, dynamic> config) async {}
  @override
  Future<void> settings(Map<String, dynamic> config) async {}
  @override
  Future<void> preview(String kind, double gain) async {}
}

void main() {
  Future<void> selectHttps(AppController app) async {
    expect(
      await app.connect('https://example.test', 'test', persist: false),
      isTrue,
    );
    expect(app.connected, isTrue);
    expect(app.origin, 'https://example.test');
  }

  test('native background call restores hang-up controls without HTTP or saved credentials', () async {
    SharedPreferences.setMockInitialValues({});
    final voice = _BackgroundCall();
    final app = AppController(voice: voice);
    await app.initialize();
    expect(app.connected, isFalse);
    expect(app.calling, isTrue);
    expect(app.sessionId, 'background');
    await app.stopCall();
    await Future<void>.delayed(Duration.zero);
    expect(app.calling, isFalse);
    app.dispose();
  });
  test(
    'failed memory write remains failed and does not mutate visible card',
    () async {
      var writes = 0;
      final app = AppController(
        apiFactory: (uri, token, pin, port) => SumoerApi(
          origin: uri,
          token: token,
          client: MockClient((r) async {
            if (r.method == 'PATCH') {
              writes++;
              expect(r.url.path, '/api/memories/one');
              return http.Response('{"error":"storage unavailable"}', 503);
            }
            return http.Response(
              '{"ok":true,"turns":[],"memories":[],"dreams":[]}',
              200,
            );
          }),
        ),
      );
      await selectHttps(app);
      app.memories = [
        {'id': 'one', 'title': '原卡', 'content': '原内容'},
      ];
      expect(await app.saveMemory('one', '新标题', '新内容', 'fact'), isFalse);
      expect(app.error, contains('503'));
      expect(writes, 1);
      expect(app.memories.single['title'], '原卡');
      app.dispose();
    },
  );
  test(
    'incomplete text stream never creates a successful final answer',
    () async {
      var streams = 0;
      final app = AppController(
        apiFactory: (uri, token, pin, port) => SumoerApi(
          origin: uri,
          token: token,
          client: MockClient((r) async {
            if (r.url.path == '/api/chat/stream') {
              streams++;
              return http.Response(
                '{"type":"delta","text":"部分回答"}\n',
                200,
                headers: {
                  'content-type': 'application/x-ndjson; charset=utf-8',
                },
              );
            }
            return http.Response(
              '{"ok":true,"turns":[],"memories":[],"dreams":[]}',
              200,
            );
          }),
        ),
      );
      await selectHttps(app);
      await app.send('你好');
      expect(app.error, isNotNull);
      expect(app.sending, isFalse);
      expect(streams, 1);
      expect(app.messages.last['content'], '部分回答');
      expect(app.messages.last['incomplete'], isTrue);
      app.dispose();
    },
  );
}
