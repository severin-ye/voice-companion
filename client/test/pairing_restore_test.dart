import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/automatic_tunnel.dart';
import 'package:sumoer/data/connection_credential.dart';
import 'package:sumoer/data/lan_tls.dart';
import 'package:sumoer/data/sumoer_api.dart';

Map<String, dynamic> paired({bool selected = false, bool running = false}) => {
  'hasPairing': true,
  'selected': selected,
  'running': running,
  'recovering': !running,
  'origin': 'https://10.144.144.1:8443',
  'certificateSha256': 'b' * 64,
  'deviceId': 'original-phone',
  if (selected) 'localPort': 5555,
};

class SavedTunnel extends AutomaticTunnel {
  Map<String, dynamic> state = paired();
  final states = StreamController<Map<String, dynamic>>.broadcast();
  Completer<Map<String, dynamic>>? pendingRestore;
  int restores = 0, prepares = 0, stops = 0;
  @override
  Stream<Map<String, dynamic>> get events => states.stream;
  @override
  Future<Map<String, dynamic>> snapshot() async => {...state};
  @override
  Future<Map<String, dynamic>> restore() async {
    restores++;
    return pendingRestore?.future ?? {...state, 'deviceKey': 'c' * 43};
  }

  @override
  Future<Map<String, dynamic>> prepare(ConnectionCredential credential) async {
    prepares++;
    state = paired(running: true);
    return {...state, 'deviceKey': 'c' * 43};
  }

  @override
  Future<void> stop() async {
    stops++;
  }

  @override
  void dispose() {
    unawaited(states.close());
    super.dispose();
  }
}

AppController modelFor(
  SavedTunnel tunnel, {
  void Function()? request,
  Future<http.Response> Function(http.Request)? response,
}) => AppController(
  automaticTunnel: tunnel,
  remoteSupported: true,
  apiFactory: (uri, token, pin, port) => SumoerApi(
    origin: uri,
    token: token,
    client: MockClient((r) async {
      request?.call();
      if (response != null) return response(r);
      return http.Response(
        jsonEncode(
          r.url.path == '/api/connection'
              ? {'ok': true, 'dataIdentity': 'fixture'}
              : {'turns': [], 'memories': [], 'dreams': []},
        ),
        200,
      );
    }),
  ),
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test(
    'cold start preserves pairing but ignores late legacy PC selection',
    () async {
      SharedPreferences.setMockInitialValues({
        'secure.origin': 'invalid base64',
      });
      final tunnel = SavedTunnel();
      final model = modelFor(tunnel);
      try {
        await model.initialize();
        expect(model.hasSavedPairing, isTrue);
        expect(model.connected, isFalse);
        expect(model.error, contains('FormatException'));
        expect(tunnel.restores, 0);
        expect(tunnel.prepares, 0);
        final startupError = model.error;
        // Late native route events cannot select a daily legacy source.
        tunnel.state = paired(selected: true, running: true);
        tunnel.states.add(tunnel.state);
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(model.connected, isFalse);
        expect(model.origin, isEmpty);
        expect(model.error, startupError);
        expect(tunnel.restores, 0);
        expect(tunnel.prepares, 0);
        expect(tunnel.state['deviceId'], 'original-phone');
        final prefs = await SharedPreferences.getInstance();
        expect(prefs.getString('secure.origin'), 'invalid base64');
      } finally {
        model.dispose();
      }
    },
  );

  test(
    'foreground recovery is singleflight and sleep rejects late completion',
    () async {
      final tunnel = SavedTunnel()..pendingRestore = Completer();
      var requests = 0;
      final model = modelFor(tunnel, request: () => requests++);
      try {
        final first = model.resumePhoneConnection();
        final second = model.resumePhoneConnection();
        await Future<void>.delayed(Duration.zero);
        expect(tunnel.restores, 1);
        await model.stopPhoneConnection();
        tunnel.pendingRestore!.complete({
          ...paired(selected: true, running: true),
          'deviceKey': 'c' * 43,
        });
        await Future.wait([first, second]);
        tunnel.states.add(paired(selected: true, running: true));
        await Future<void>.delayed(Duration.zero);
        expect(model.connectionSleeping, isTrue);
        expect(model.connected, isFalse);
        expect(requests, 0);
        expect(tunnel.restores, 1);
        model.setPhoneForeground(false);
        await model.resumePhoneConnection();
        expect(tunnel.restores, 1);
      } finally {
        model.dispose();
      }
    },
  );

  test(
    'foreground cannot resume saved pair; explicit compatibility API can',
    () async {
      final tunnel = SavedTunnel();
      final model = modelFor(tunnel);
      try {
        await model.initialize();
        await model.stopPhoneConnection();
        model.setPhoneForeground(false);
        tunnel.state = {
          ...paired(selected: true, running: false),
          'suspended': true,
        };
        tunnel.pendingRestore = Completer();
        await model.resumeForegroundConnection();
        expect(tunnel.restores, 0);
        expect(model.connected, isFalse);
        expect(model.connectionSleeping, isTrue);
        final work = model.resumePhoneConnection();
        await Future<void>.delayed(Duration.zero);
        tunnel.pendingRestore!.complete({
          ...paired(selected: true, running: true),
          'deviceKey': 'c' * 43,
          'suspended': false,
        });
        await work;
        expect(model.connected, isTrue);
        expect(model.connectionSleeping, isFalse);
        expect(tunnel.prepares, 0);
      } finally {
        model.dispose();
      }
    },
  );

  test(
    'TLS interruption recovers but verified rejected pin keeps pair blocked',
    () async {
      for (final rejected in [false, true]) {
        final tunnel = SavedTunnel()
          ..state = paired(selected: true, running: true);
        var attempts = 0;
        final model = modelFor(
          tunnel,
          response: (r) async {
            if (r.url.path == '/api/connection' && ++attempts == 1) {
              if (rejected) throw const CertificatePinException();
              throw const HandshakeException(
                'Connection terminated during handshake',
              );
            }
            return http.Response(
              '{"ok":true,"turns":[],"memories":[],"dreams":[]}',
              200,
            );
          },
        );
        try {
          await model.resumePhoneConnection();
          expect(model.hasSavedPairing, isTrue);
          expect(model.pairingSecurityIssue, rejected);
          expect(model.connected, !rejected);
          expect(attempts, rejected ? 1 : 2);
        } finally {
          model.dispose();
        }
      }
    },
  );

  test('selected attach transient HTTP failure retries reads and security failure does not', () async {
    for (final status in [503, 401]) {
      final tunnel = SavedTunnel()
        ..state = paired(selected: true, running: true);
      var attempts = 0;
      final model = modelFor(
        tunnel,
        response: (r) async {
          if (r.url.path == '/api/connection') {
            attempts++;
            if (attempts == 1) return http.Response('{}', status);
          }
          return http.Response(
            '{"ok":true,"turns":[],"memories":[],"dreams":[]}',
            200,
          );
        },
      );
      try {
        await model.resumePhoneConnection();
        expect(attempts, status == 401 ? 1 : 2);
        expect(model.pairingSecurityIssue, status == 401);
        expect(model.hasSavedPairing, isTrue);
        expect(tunnel.restores, 1);
        expect(tunnel.prepares, 0);
        if (status == 401) {
          expect(model.pairingTitle, '配对需要核对');
          tunnel.states.add(tunnel.state);
          await model.resumeForegroundConnection();
          await Future<void>.delayed(Duration.zero);
          expect(attempts, 1);
        }
      } finally {
        model.dispose();
      }
    }
  });

  test(
    'legacy raw remains encrypted without implicit native migration',
    () async {
      final raw =
          ConnectionCredential.prefix +
          base64Url
              .encode(
                utf8.encode(
                  jsonEncode({
                    'origin': 'https://10.144.144.1:8443',
                    'token': 'a' * 43,
                    'certificateSha256': 'b' * 64,
                    'lanOrigins': ['https://192.168.1.3:52525'],
                  }),
                ),
              )
              .replaceAll('=', '');
      SharedPreferences.setMockInitialValues({
        'secure.remoteCredential': base64Encode(utf8.encode(raw)),
        'secure.origin': base64Encode(utf8.encode('https://10.144.144.1:8443')),
      });
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(
            const MethodChannel('sumoer/credentials'),
            (call) async => (call.arguments as Map)['bytes'],
          );
      final tunnel = SavedTunnel()..state = {'hasPairing': false};
      final model = modelFor(tunnel);
      try {
        await model.initialize();
        expect(tunnel.prepares, 0);
        expect(model.hasSavedPairing, isFalse);
        expect(model.connected, isFalse);
        await model.resumeForegroundConnection();
        expect(tunnel.prepares, 0);
        expect(tunnel.restores, 0);
        final prefs = await SharedPreferences.getInstance();
        expect(
          prefs.getString('secure.remoteCredential'),
          base64Encode(utf8.encode(raw)),
        );
        expect(
          prefs.getString('secure.origin'),
          base64Encode(utf8.encode('https://10.144.144.1:8443')),
        );
        // The explicit compatibility entry remains available without migration.
        expect(
          await model.connectAutomaticCredential(raw, persist: false),
          isTrue,
        );
        expect(tunnel.prepares, 1);
        expect(model.hasSavedPairing, isTrue);
        expect(model.pairingTitle, '等待电脑选择');
        expect(model.connected, isFalse);
      } finally {
        model.dispose();
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(
              const MethodChannel('sumoer/credentials'),
              null,
            );
      }
    },
  );

  test('background native selection and silence cannot select a daily legacy source', () async {
    final tunnel = SavedTunnel();
    final model = modelFor(tunnel);
    try {
      await model.initialize();
      model.setPhoneForeground(false);
      tunnel.state = paired(selected: true, running: true);
      tunnel.states.add(tunnel.state);
      tunnel.states.add(tunnel.state);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(model.connected, isFalse);
      expect(model.origin, isEmpty);
      expect(tunnel.restores, 0);
      expect(tunnel.prepares, 0);
      tunnel.states.add({...paired(), 'reason': 'silence', 'suspended': true});
      await Future<void>.delayed(Duration.zero);
      tunnel.states.add(paired(selected: true, running: true));
      await Future<void>.delayed(Duration.zero);
      expect(model.connectionSleeping, isFalse);
      expect(model.connected, isFalse);
      expect(tunnel.restores, 0);
      expect(tunnel.state['deviceId'], 'original-phone');
    } finally {
      model.dispose();
    }
  });

  for (final reason in [
    'pairing_corrupt',
    'pairing_storage',
    'bluetooth_permission',
  ]) {
    test(
      '$reason stays preserved without becoming daily connection authority',
      () async {
        final tunnel = SavedTunnel()..state = {...paired(), 'reason': reason};
        final model = modelFor(tunnel);
        try {
          await model.initialize();
          expect(model.hasSavedPairing, isTrue);
          expect(model.error, contains('尚未连接服务器'));
          expect(tunnel.state['reason'], reason);
          expect(tunnel.state['deviceId'], 'original-phone');
          expect(tunnel.restores, 0);
          tunnel.states.add(paired(selected: true, running: true));
          await model.resumeForegroundConnection();
          await Future<void>.delayed(Duration.zero);
          expect(tunnel.restores, 0);
          expect(model.connected, isFalse);
        } finally {
          model.dispose();
        }
      },
    );
  }

  test('sleep cancels pending HTTP attach and its readiness retry', () async {
    final tunnel = SavedTunnel()..state = paired(selected: true, running: true);
    final pending = Completer<http.Response>();
    var attempts = 0;
    final model = modelFor(
      tunnel,
      response: (r) async {
        attempts++;
        return pending.future;
      },
    );
    try {
      final work = model.resumePhoneConnection();
      await Future<void>.delayed(Duration.zero);
      expect(attempts, 1);
      await model.stopPhoneConnection();
      pending.complete(http.Response('{"ok":true}', 200));
      await work;
      await Future<void>.delayed(const Duration(milliseconds: 250));
      expect(model.connected, isFalse);
      expect(model.connectionSleeping, isTrue);
      expect(attempts, 1);
      expect(tunnel.restores, 1);
    } finally {
      model.dispose();
    }
  });
}
