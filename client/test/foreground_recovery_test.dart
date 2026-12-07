import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/voice/call_transport.dart';

class Voice extends CallTransport {
  final controller = StreamController<Map<String, dynamic>>.broadcast();
  Map<String, dynamic> status = {'state': 'closed'};
  int starts = 0;
  @override
  Stream<Map<String, dynamic>> get events => controller.stream;
  @override
  Future<Map<String, dynamic>> attach() async => status;
  @override
  Future<void> start(Map<String, dynamic> config) async {
    starts++;
  }

  @override
  Future<void> stop({String reason = 'manual'}) async {}
  @override
  Future<void> settings(Map<String, dynamic> config) async {}
  @override
  Future<void> preview(String kind, double gain) async {}
  @override
  Future<void> dispose() => controller.close();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({
      'secure.origin': base64Encode(utf8.encode('https://saved.test')),
      'secure.access': base64Encode(utf8.encode('private-access')),
      'currentConnection': 'manualHttps',
    });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('sumoer/credentials'),
          (call) async => (call.arguments as Map)['bytes'],
        );
  });
  SumoerApi service(Uri uri, String token) => SumoerApi(
    origin: uri,
    token: token,
    client: MockClient(
      (r) async => http.Response(
        jsonEncode(
          r.url.path == '/api/connection'
              ? {'ok': true, 'dataIdentity': 'same'}
              : {'turns': [], 'memories': [], 'dreams': []},
        ),
        200,
      ),
    ),
  );
  test('foreground restores saved HTTPS after native silence closed HTTP connection', () async {
    final voice = Voice();
    final model = AppController(
      voice: voice,
      remoteSupported: false,
      apiFactory: (u, t, p, port) => service(u, t),
    );
    await model.initialize();
    expect(model.connected, isTrue);
    voice.controller.add({
      'event': 'state',
      'state': 'closed',
      'reason': 'silence',
    });
    await Future<void>.delayed(Duration.zero);
    expect(model.connected, isFalse);
    await model.resumeForegroundConnection();
    expect(model.connected, isTrue);
    expect(model.callState, 'closed');
    expect(voice.starts, 0);
    model.dispose();
  });
  test(
    'foreground reconciles native closed call without starting microphone',
    () async {
      final voice = Voice();
      final model =
          AppController(
              voice: voice,
              api: service(Uri.parse('https://saved.test'), 'private-access'),
            )
            ..health = {'ok': true}
            ..callState = 'connected';
      await model.resumeForegroundConnection();
      expect(model.callState, 'closed');
      expect(voice.starts, 0);
      model.dispose();
    },
  );
  test('concurrent foreground recovery shares native observation and stale endpoint cannot win', () async {
    final pending = Completer<http.Response>();
    var probes = 0;
    final old = SumoerApi(
      origin: Uri.parse('https://old.test'),
      token: 'private',
      client: MockClient((r) async {
        if (r.url.path == '/api/connection') {
          probes++;
          return pending.future;
        }
        return http.Response('{}', 200);
      }),
    );
    final model = AppController(
      api: old,
      apiFactory: (u, t, p, port) => service(u, t),
    )..health = {'ok': true};
    final first = model.resumeForegroundConnection();
    final second = model.resumeForegroundConnection();
    await Future<void>.delayed(Duration.zero);
    expect(probes, 1);
    expect(
      await model.connect('https://new.test', 'private', persist: false),
      isTrue,
    );
    pending.complete(http.Response('{"ok":true,"dataIdentity":"old"}', 200));
    await Future.wait([first, second]);
    expect(model.api.origin.host, 'new.test');
    expect(model.health?['dataIdentity'], 'same');
    model.dispose();
  });
}
