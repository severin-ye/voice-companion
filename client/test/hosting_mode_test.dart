import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final requests = <String>[];
  final awake = <bool>[];
  var fail = false;
  late AppController model;
  setUp(() {
    requests.clear();
    awake.clear();
    fail = false;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel('sumoer/lifecycle'), (
          call,
        ) async {
          if (call.method == 'hostAwake') awake.add(call.arguments as bool);
          return true;
        });
    final api = SumoerApi(
      origin: Uri.parse('http://127.0.0.1:8787'),
      token: 'test',
      allowLoopbackHttp: true,
      client: MockClient((request) async {
        requests.add(request.url.path);
        if (fail) return http.Response('{}', 503);
        final enabled =
            request.method == 'PUT' &&
            jsonDecode(request.body)['enabled'] == true;
        return http.Response(
          jsonEncode({'enabled': enabled, 'credentials': <Object>[]}),
          200,
        );
      }),
    );
    model = AppController(api: api)..health = {'ok': true};
    model.origin = api.origin.toString();
  });
  tearDown(() => model.dispose());

  test(
    'hosting uses same API/state and blocks local audio until disabled',
    () async {
      final originalApi = model.api;
      expect(await model.setServerMode(true), isTrue);
      expect(model.hosting, isTrue);
      await model.startCall();
      expect(model.calling, isFalse);
      expect(model.api, same(originalApi));
      expect(await model.setServerMode(false), isTrue);
      expect(model.hosting, isFalse);
      expect(awake, [true, false]);
      expect(requests.where((path) => path == '/api/lan-host'), [
        '/api/lan-host',
        '/api/lan-host',
      ]);
      expect(requests.any((path) => path.startsWith('/api/history')), isTrue);
    },
  );
  test('active native call cannot switch mode or open LAN listener', () async {
    model.callState = 'connected';
    expect(await model.setServerMode(true), isFalse);
    expect(requests, isEmpty);
    expect(awake, isEmpty);
    expect(model.error, contains('通话'));
  });
  test(
    'failed enable never reports hosting success or keeps PC awake',
    () async {
      fail = true;
      expect(await model.setServerMode(true), isFalse);
      expect(model.hosting, isFalse);
      expect(awake, isEmpty);
      expect(model.error, isNotNull);
    },
  );
}
