import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/automatic_tunnel.dart';
import 'package:sumoer/data/connection_credential.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/voice/call_transport.dart';

String encoded(Map<String, dynamic> data) =>
    ConnectionCredential.prefix +
    base64Url.encode(utf8.encode(jsonEncode(data))).replaceAll('=', '');
Map<String, dynamic> get config => {
  'origin': 'https://10.144.144.1:8443',
  'token': 'a' * 43,
  'certificateSha256': 'b' * 64,
  'lanOrigins': ['https://192.168.1.3:52525'],
};

class Tunnel extends AutomaticTunnel {
  final states = StreamController<Map<String, dynamic>>.broadcast();
  bool selected = true;
  int prepares = 0;
  @override
  Stream<Map<String, dynamic>> get events => states.stream;
  @override
  Future<Map<String, dynamic>> prepare(ConnectionCredential credential) async {
    prepares++;
    return {
      'selected': selected,
      'running': true,
      'localPort': 5555,
      'deviceKey': 'c' * 43,
    };
  }

  @override
  void dispose() {
    unawaited(states.close());
    super.dispose();
  }
}

class Voice extends CallTransport {
  final states = StreamController<Map<String, dynamic>>.broadcast();
  @override
  Stream<Map<String, dynamic>> get events => states.stream;
  @override
  Future<void> dispose() => states.close();
  @override
  Future<void> start(Map<String, dynamic> config) async {}
  @override
  Future<void> stop({String reason = 'manual'}) async {}
  @override
  Future<void> settings(Map<String, dynamic> config) async {}
  @override
  Future<void> preview(String kind, double gain) async {}
  @override
  Future<Map<String, dynamic>> attach() async => {'state': 'closed'};
}

void main() {
  test('stable identity admits changed LAN ports but rejects arbitrary destinations', () {
    expect(ConnectionCredential.parse(encoded(config)).origin.port, 8443);
    for (final bad in [
      {...config, 'origin': 'https://10.144.144.1:9999'},
      {
        ...config,
        'lanOrigins': ['https://example.com:55'],
      },
      {
        ...config,
        'lanOrigins': ['http://192.168.1.3:55'],
      },
      {
        ...config,
        'bluetooth': {
          'address': '00:11:22:33:44:55',
          'serviceUuid': 'other',
          'protocolVersion': 1,
        },
      },
    ]) {
      expect(
        () => ConnectionCredential.parse(encoded(bad)),
        throwsFormatException,
      );
    }
  });
  for (final reason in ['silence', 'manual']) {
    test('$reason terminal separates sleeping from ordinary hangup', () async {
      final tunnel = Tunnel();
      final voice = Voice();
      var requests = 0;
      final model = AppController(
        voice: voice,
        automaticTunnel: tunnel,
        remoteSupported: true,
        apiFactory: (uri, token, pin, port) => SumoerApi(
          origin: uri,
          token: token,
          client: MockClient((request) async {
            requests++;
            return http.Response(
              jsonEncode(
                request.url.path == '/api/connection'
                    ? {'ok': true, 'dataIdentity': 'fixture'}
                    : {'turns': [], 'memories': [], 'dreams': []},
              ),
              200,
            );
          }),
        ),
      );
      try {
        expect(
          await model.connectAutomaticCredential(
            encoded(config),
            persist: false,
          ),
          isTrue,
        );
        expect(model.connected, isTrue);
        final before = requests;
        voice.states.add({
          'event': 'state',
          'state': 'closed',
          'reason': reason,
        });
        await Future<void>.delayed(Duration.zero);
        expect(model.connectionSleeping, reason == 'silence');
        expect(model.connected, reason != 'silence');
        if (reason == 'silence') {
          tunnel.states.add({
            'selected': true,
            'running': true,
            'localPort': 5555,
          });
          await Future<void>.delayed(Duration.zero);
          expect(model.connected, isFalse);
          expect(tunnel.prepares, 1);
          expect(
            requests,
            before,
          ); // no dream refresh or automatic data reconnection
        }
      } finally {
        model.dispose();
      }
    });
  }
  test(
    'paired inactive phone cannot read conversations until selected',
    () async {
      final tunnel = Tunnel()..selected = false;
      var requests = 0;
      final model = AppController(
        automaticTunnel: tunnel,
        remoteSupported: true,
        apiFactory: (uri, token, pin, port) {
          requests++;
          throw StateError('inactive API must not be created');
        },
      );
      try {
        expect(
          await model.connectAutomaticCredential(
            encoded(config),
            persist: false,
          ),
          isTrue,
        );
        expect(model.connected, isFalse);
        expect(model.phoneConnection['running'], isTrue);
        expect(requests, 0);
      } finally {
        model.dispose();
      }
    },
  );
}
