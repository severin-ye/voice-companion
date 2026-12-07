import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';

void main() {
  test(
    'cancel before headers ignores late events without replaying write',
    () async {
      final pending = Completer<http.Response>();
      var writes = 0;
      final api = SumoerApi(
        origin: Uri.parse('https://example.test'),
        token: 'test',
        client: MockClient((_) {
          writes++;
          return pending.future;
        }),
      );
      final model = AppController(api: api)..health = {'ok': true};
      final sent = model.send('hello');
      await Future<void>.delayed(Duration.zero);
      await model.cancelMessage();
      await sent;
      pending.complete(http.Response('{"type":"done","text":"late"}\n', 200));
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(writes, 1);
      expect(model.messages.last['content'], '');
      expect(model.messages.last['incomplete'], isTrue);
      expect(model.sending, isFalse);
      model.dispose();
    },
  );

  test('headers timeout releases sending without replaying write', () async {
    var writes = 0;
    final pending = Completer<http.Response>();
    final api = SumoerApi(
      origin: Uri.parse('https://example.test'),
      token: 'secret',
      chatResponseTimeout: const Duration(milliseconds: 20),
      client: MockClient((_) {
        writes++;
        return pending.future;
      }),
    );
    final model = AppController(api: api)..health = {'ok': true};
    await model.send('hello').timeout(const Duration(seconds: 1));
    expect(model.sending, isFalse);
    expect(model.messages.last['incomplete'], isTrue);
    expect(writes, 1);
    pending.complete(http.Response('{"type":"done","text":"late"}\n', 200));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(model.messages.last['content'], '');
    model.dispose();
  });
  test('silent SSE preserves partial and releases sending', () async {
    final bytes = StreamController<List<int>>();
    final api = SumoerApi(
      origin: Uri.parse('https://example.test'),
      token: 'secret',
      chatIdleTimeout: const Duration(milliseconds: 20),
      client: MockClient.streaming(
        (_, _) async => http.StreamedResponse(
          bytes.stream,
          200,
          headers: {'content-type': 'text/event-stream'},
        ),
      ),
    );
    final model = AppController(api: api)..health = {'ok': true};
    final sent = model.send('hello');
    await Future<void>.delayed(Duration.zero);
    bytes.add(utf8.encode('data: {"type":"delta","delta":"partial"}\n\n'));
    await sent.timeout(const Duration(seconds: 1));
    expect(model.messages.last['content'], 'partial');
    expect(model.messages.last['incomplete'], isTrue);
    expect(model.sending, isFalse);
    await bytes.close();
    model.dispose();
  });
}
