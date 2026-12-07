import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/voice/call_transport.dart';

class _Voice extends CallTransport {
  final changes = StreamController<Map<String, dynamic>>.broadcast();
  int starts = 0;
  String nativeState = 'closed';
  bool emitClosed = true;
  Completer<void>? permission;
  @override
  Stream<Map<String, dynamic>> get events => changes.stream;
  @override
  Future<Map<String, dynamic>> attach() async => {'state': nativeState};
  @override
  Future<void> start(Map<String, dynamic> config) async {
    starts++;
    await permission?.future;
  }

  @override
  Future<void> stop({String reason = 'manual'}) async {
    if (emitClosed) changes.add({'event': 'state', 'state': 'closed'});
  }

  @override
  Future<void> settings(Map<String, dynamic> config) async {}
  @override
  Future<void> preview(String kind, double gain) async {}
  @override
  Future<void> dispose() => changes.close();
}

void main() {
  test('stop while native permission is pending closes before late cancelled start', () async {
    final voice = _Voice()
      ..emitClosed = false
      ..permission = Completer<void>();
    final api = SumoerApi(
      origin: Uri.parse('https://example.test'),
      token: 'test',
      client: MockClient(
        (_) async => http.Response(
          '{"ok":true}',
          200,
          headers: {'set-cookie': 'sumoer_access_1234=test; HttpOnly'},
        ),
      ),
    );
    final model = AppController(api: api, voice: voice)..health = {'ok': true};
    final start = model.startCall();
    await Future<void>.delayed(Duration.zero);
    expect(voice.starts, 1);
    await model.stopCall();
    expect(model.calling, isFalse);
    voice.permission!.completeError(StateError('permission cancelled'));
    await start;
    expect(model.callState, 'closed');
    expect(model.error, isNull);
    model.dispose();
  });

  for (final state in ['connected', 'closing']) {
    test('native $state remains protected after stop snapshot', () async {
      final voice = _Voice()
        ..emitClosed = false
        ..nativeState = state;
      final model = AppController(voice: voice)..callState = state;
      await model.stopCall();
      expect(model.calling, isTrue);
      expect(model.callState, state);
      model.dispose();
    });
  }

  test('microphone level updates do not rebuild the entire conversation or settings page', () async {
    final voice = _Voice();
    final model = AppController(voice: voice);
    var wholePageUpdates = 0;
    model.addListener(() => wholePageUpdates++);
    try {
      voice.changes.add({'event': 'level', 'level': 0.4});
      await Future<void>.delayed(Duration.zero);
      expect(model.level, 0.4);
      expect(wholePageUpdates, 0);
    } finally {
      model.dispose();
    }
  });
  test('hanging up during pairing cannot open the microphone when credentials arrive late', () async {
    final paired = Completer<http.Response>();
    final voice = _Voice()..emitClosed = false;
    final api = SumoerApi(
      origin: Uri.parse('https://example.test'),
      token: 'test',
      client: MockClient((_) => paired.future),
    );
    final model = AppController(api: api, voice: voice)..health = {'ok': true};
    try {
      final start = model.startCall();
      await Future<void>.delayed(Duration.zero);
      expect(model.callState, 'connecting');
      await model.stopCall();
      paired.complete(
        http.Response(
          '{"ok":true}',
          200,
          headers: {'set-cookie': 'sumoer_access_1234=test; HttpOnly'},
        ),
      );
      await start;
      expect(voice.starts, 0);
      expect(model.callState, 'closed');
    } finally {
      model.dispose();
      api.close();
    }
  });
}
