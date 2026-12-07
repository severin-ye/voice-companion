import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
// Backend writes deliberately bypass the Dart cache to model an upgrade.
// ignore: depend_on_referenced_packages
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/automatic_tunnel.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/voice/call_transport.dart';

class DelayedAttach implements CallTransport {
  final firstAttach = Completer<Map<String, dynamic>>();
  int attaches = 0;
  @override
  Stream<Map<String, dynamic>> get events => const Stream.empty();
  @override
  Future<Map<String, dynamic>> attach() async {
    attaches++;
    return attaches == 1 ? firstAttach.future : {'state': 'closed'};
  }

  @override
  Future<void> start(Map<String, dynamic> config) async {}
  @override
  Future<void> stop({String reason = 'manual'}) async {}
  @override
  Future<void> settings(Map<String, dynamic> config) async {}
  @override
  Future<void> preview(String kind, double gain) async {}
  @override
  Future<void> dispose() async {}
}

class SavedComputer extends AutomaticTunnel {
  final states = StreamController<Map<String, dynamic>>.broadcast();
  int restores = 0;
  bool snapshotUnavailable = false;
  Map<String, dynamic> get state => {
    'hasPairing': true,
    'selected': true,
    'running': true,
    'origin': 'https://10.144.144.1:8443',
    'certificateSha256': 'b' * 64,
    'deviceKey': 'c' * 43,
    'localPort': 5555,
  };
  @override
  Stream<Map<String, dynamic>> get events => states.stream;
  @override
  Future<Map<String, dynamic>> snapshot() async {
    if (snapshotUnavailable) throw PlatformException(code: 'pairing_storage');
    return state;
  }

  @override
  Future<Map<String, dynamic>> restore() async {
    restores++;
    return state;
  }

  @override
  void dispose() {
    unawaited(states.close());
    super.dispose();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('sumoer/credentials'),
          (call) async => (call.arguments as Map)['bytes'],
        );
  });
  AppController controller(
    SavedComputer tunnel, {
    CallTransport? voice,
    bool Function()? unavailable,
  }) => AppController(
    voice: voice,
    automaticTunnel: tunnel,
    remoteSupported: true,
    apiFactory: (uri, token, pin, port) => SumoerApi(
      origin: uri,
      token: token,
      client: MockClient(
        (request) async => http.Response(
          jsonEncode(
            request.url.host == 'failed.test' || unavailable?.call() == true
                ? {'message': 'unavailable'}
                : request.url.path == '/api/connection'
                ? {'ok': true, 'dataIdentity': request.url.host}
                : {'turns': [], 'memories': [], 'dreams': []},
          ),
          request.url.host == 'failed.test' || unavailable?.call() == true
              ? 503
              : 200,
        ),
      ),
    ),
  );

  test('successful foreground recovery clears the active connection failure and retains its history', () async {
    final first = controller(SavedComputer());
    expect(await first.connect('https://server.test', 'server-token'), isTrue);
    first.dispose();
    var unavailable = true;
    final model = controller(SavedComputer(), unavailable: () => unavailable);
    try {
      await model.initialize();
      expect(model.connected, isFalse);
      expect(model.agentSummary['startup']['errorCode'], 'connection_failed');
      unavailable = false;
      await model.resumeForegroundConnection();
      expect(model.connected, isTrue);
      expect(model.agentSummary['startup']['phase'], 'ready');
      expect(model.agentSummary['startup']['errorCode'], isNull);
      expect(
        model.agentSummary['startup']['initialErrorCode'],
        'connection_failed',
      );
    } finally {
      model.dispose();
    }
  });

  test(
    'foreground restoration waits for cold startup instead of racing pairing',
    () async {
      final first = controller(SavedComputer());
      expect(
        await first.connect('https://server.test', 'server-token'),
        isTrue,
      );
      first.dispose();
      final voice = DelayedAttach();
      final model = controller(SavedComputer(), voice: voice);
      try {
        final startup = model.initialize();
        final foreground = model.resumeForegroundConnection();
        await Future<void>.delayed(Duration.zero);
        expect(voice.attaches, 1);
        expect(model.connecting, isFalse);
        voice.firstAttach.complete({'state': 'closed'});
        await Future.wait([startup, foreground]);
        expect(model.connected, isTrue);
        expect(model.agentSummary['startup']['phase'], 'ready');
        expect(model.agentSummary['startup']['errorCode'], isNull);
        expect(model.api.origin.host, 'server.test');
      } finally {
        if (!voice.firstAttach.isCompleted) {
          voice.firstAttach.complete({'state': 'closed'});
        }
        model.dispose();
      }
    },
  );

  test('cold startup reloads pairing when the preference cache predates disk state', () async {
    final cached = await SharedPreferences.getInstance();
    expect(cached.getString('secure.origin'), isNull);
    final store = SharedPreferencesStorePlatform.instance;
    await store.setValue('String', 'flutter.currentConnection', 'manualHttps');
    await store.setValue(
      'String',
      'flutter.secure.origin',
      base64Encode(utf8.encode('https://server.test')),
    );
    await store.setValue(
      'String',
      'flutter.secure.access',
      base64Encode(utf8.encode('server-token')),
    );
    final model = controller(SavedComputer());
    try {
      await model.initialize();
      expect(model.connected, isTrue);
      expect(model.api.origin.host, 'server.test');
    } finally {
      model.dispose();
    }
  });

  test('cold startup retains old computer pairing without selecting or restoring it', () async {
    SharedPreferences.setMockInitialValues({'currentConnection': 'computer'});
    final tunnel = SavedComputer();
    final model = controller(tunnel);
    try {
      await model.initialize();
      expect(tunnel.restores, 0);
      expect(model.connected, isFalse);
      expect(model.hasSavedPairing, isTrue);
      tunnel.states.add(tunnel.state);
      await Future<void>.delayed(Duration.zero);
      expect(model.connected, isFalse);
      expect(
        (await SharedPreferences.getInstance()).getString('currentConnection'),
        'computer',
      );
    } finally {
      model.dispose();
    }
  });

  test(
    'saved manual HTTPS wins cold startup with existing native pairing',
    () async {
      final first = controller(SavedComputer());
      expect(
        await first.connect('https://server.test', 'server-token'),
        isTrue,
      );
      first.dispose();
      final tunnel = SavedComputer();
      final restored = controller(tunnel);
      try {
        await restored.initialize();
        expect(restored.api.origin.host, 'server.test');
        expect(restored.hasSavedPairing, isTrue);
        expect(tunnel.restores, 0);
      } finally {
        restored.dispose();
      }
    },
  );

  test(
    'old native events cannot detach manual API or interrupt its call',
    () async {
      final tunnel = SavedComputer();
      final model = controller(tunnel);
      try {
        await model.initialize();
        expect(
          await model.connect('https://server.test', 'server-token'),
          isTrue,
        );
        final selected = model.api;
        model.callState = 'connected'; // No microphone or real call is started.
        for (final event in [
          {'selected': false},
          {'running': false},
          {'reason': 'stop'},
          {'reason': 'silence'},
          {'selected': true, 'running': true},
        ]) {
          tunnel.states.add(event);
          await Future<void>.delayed(Duration.zero);
          expect(identical(model.api, selected), isTrue);
          expect(model.connected, isTrue);
          expect(model.callState, 'connected');
          expect(model.connectionSleeping, isFalse);
          expect(model.origin, 'https://server.test');
        }
        model.callState = 'closed';
        await model.resumeForegroundConnection();
        expect(identical(model.api, selected), isTrue);
        await model.resumePhoneConnection();
        expect(model.api.origin.host, '10.144.144.1');
      } finally {
        model.dispose();
      }
      final restarted = controller(SavedComputer());
      try {
        await restarted.initialize();
        // Explicit legacy selection is session-only; cold startup returns to the saved server.
        expect(restarted.api.origin.host, 'server.test');
      } finally {
        restarted.dispose();
      }
    },
  );

  test(
    'manual startup does not depend on old native storage availability',
    () async {
      final first = controller(SavedComputer());
      expect(
        await first.connect('https://server.test', 'server-token'),
        isTrue,
      );
      first.dispose();
      final restored = controller(SavedComputer()..snapshotUnavailable = true);
      try {
        await restored.initialize();
        expect(restored.connected, isTrue);
        expect(restored.api.origin.host, 'server.test');
      } finally {
        restored.dispose();
      }
    },
  );

  test(
    'failed replacement preserves an already selected manual HTTPS service',
    () async {
      final model = controller(SavedComputer());
      try {
        expect(
          await model.connect('https://server.test', 'server-token'),
          isTrue,
        );
        final prefs = await SharedPreferences.getInstance();
        final before = {for (final key in prefs.getKeys()) key: prefs.get(key)};
        expect(
          await model.connect('https://failed.test', 'bad-token'),
          isFalse,
        );
        expect(model.api.origin.host, 'server.test');
        expect({
          for (final key in prefs.getKeys()) key: prefs.get(key),
        }, before);
      } finally {
        model.dispose();
      }
    },
  );

  test('failed computer restoration keeps the selected HTTPS API and ignores old events', () async {
    final tunnel = SavedComputer();
    final model = controller(tunnel);
    try {
      await model.initialize();
      expect(
        await model.connect('https://server.test', 'server-token'),
        isTrue,
      );
      final original = model.api;
      tunnel.snapshotUnavailable = true;
      await model.resumePhoneConnection();
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('currentConnection'), 'manualHttps');
      tunnel.states.add({'selected': false});
      await Future<void>.delayed(Duration.zero);
      expect(identical(model.api, original), isTrue);
      expect(model.connected, isTrue);
    } finally {
      model.dispose();
    }
  });

  test('failed manual verification leaves computer selection and saved state intact', () async {
    final tunnel = SavedComputer();
    final model = controller(tunnel);
    try {
      await model.initialize();
      // Exercise the retained explicit compatibility route, never cold-start it.
      await model.resumePhoneConnection();
      final previous = model.api;
      final prefs = await SharedPreferences.getInstance();
      final before = {for (final key in prefs.getKeys()) key: prefs.get(key)};
      expect(await model.connect('https://failed.test', 'bad-token'), isFalse);
      expect(identical(model.api, previous), isTrue);
      expect({for (final key in prefs.getKeys()) key: prefs.get(key)}, before);
      tunnel.states.add({'selected': false});
      await Future<void>.delayed(Duration.zero);
      expect(model.connected, isFalse);
    } finally {
      model.dispose();
    }
  });
}
