import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app_controller.dart';

void main() {
  test('local connection is ready without waiting for cloud health probing', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final requested = <String>[];
    server.listen((request) async {
      requested.add(request.uri.path);
      final body = switch (request.uri.path) {
        '/api/connection' => {'ok': true, 'appVersion': '10.1.0'},
        '/api/history' => {'turns': [], 'total': 0},
        '/api/memories' => {'memories': []},
        '/api/dreams' => {'dreams': []},
        _ => <String, dynamic>{},
      };
      if (request.uri.path == '/api/health') {
        request.response.statusCode = 503;
      }
      request.response.headers.contentType = ContentType.json;
      request.response.write(jsonEncode(body));
      await request.response.close();
    });
    final model = AppController();
    try {
      expect(await model.connect('http://127.0.0.1:${server.port}', 'test', persist: false), isTrue, reason: model.error);
      expect(model.connected, isTrue);
      expect(requested, contains('/api/connection'));
      expect(requested, isNot(contains('/api/health')));
    } finally {
      model.dispose();
      await server.close(force: true);
    }
  }, skip: !Platform.isWindows);
}
