import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';

void main() {
  test('first text turn omits an absent session and the follow-up keeps its assigned session', () async {
    final requests = <Map<String, dynamic>>[];
    final api = SumoerApi(origin: Uri.parse('https://example.test'), token: 'test',
      client: MockClient((request) async {
        final body = jsonDecode(request.body) as Map<String, dynamic>;
        requests.add(body);
        if (body.containsKey('sessionId') && body['sessionId'] is! String) return http.Response('{}', 400);
        return http.Response('${jsonEncode({'type':'session','sessionId':'wire-session'})}\n${jsonEncode({'type':'done','text':'wire reply'})}\n', 200,
          headers: {'content-type':'application/x-ndjson'});
      }));
    final model = AppController(api: api)..health = {'ok':true};
    try {
      await model.send('first');
      expect(model.error, isNull);
      expect(model.messages.last['incomplete'], isFalse);
      expect(requests.first.containsKey('sessionId'), isFalse);
      expect(model.sessionId, 'wire-session');
      await model.send('next');
      expect(requests.last['sessionId'], 'wire-session');
      expect(model.messages.last['content'], 'wire reply');
    } finally { model.dispose(); api.close(); }
  });
}
