import 'dart:typed_data';
import 'dart:async';

import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/voice/call_transport.dart';

import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/voice/segmenter.dart';
import 'package:sumoer/voice/voice_preferences.dart';

class _SettingsVoice extends CallTransport {
  final changes = StreamController<Map<String, dynamic>>.broadcast();
  Map<String, dynamic> attached = {'state': 'closed'};
  Map<String, dynamic>? saved;
  @override
  Stream<Map<String, dynamic>> get events => changes.stream;
  @override
  Future<Map<String, dynamic>> attach() async => attached;
  @override
  Future<void> settings(Map<String, dynamic> config) async {
    saved = Map.of(config);
  }

  @override
  Future<void> start(Map<String, dynamic> config) async {
    saved = Map.of(config);
  }

  @override
  Future<void> stop({String reason = 'manual'}) async {}
  @override
  Future<void> preview(String kind, double gain) async {}
  @override
  Future<void> dispose() => changes.close();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('legacy prefs migrate, save, restart and native attach preserve both settings', () async {
    SharedPreferences.setMockInitialValues({'autoEnd': false});
    final voice = _SettingsVoice();
    final first = AppController(voice: voice);
    await first.initialize();
    expect(first.interruptionSensitivity, 'sensitive');
    expect(first.autoEndMinutes, 10);
    expect(first.autoEnd, false);
    first.interruptionSensitivity = 'balanced';
    first.autoEndMinutes = 23;
    await first.saveSettings();
    expect(voice.saved!['autoEndMinutes'], 23);
    expect(voice.saved!['interruptionSensitivity'], 'balanced');
    first.dispose();
    final restored = AppController();
    await restored.initialize();
    expect(restored.autoEndMinutes, 23);
    expect(restored.interruptionSensitivity, 'balanced');
    restored.dispose();
    final live = _SettingsVoice()
      ..attached = {
        'state': 'connected',
        'config': {
          'autoEndMinutes': 42,
          'interruptionSensitivity': 'noiseResistant',
        },
      };
    final attached = AppController(voice: live);
    await attached.initialize();
    expect(attached.autoEndMinutes, 42);
    expect(attached.interruptionSensitivity, 'noiseResistant');
    attached.dispose();
  });

  test('same sequence starts at 6/9/13 frames and keeps prefix', () {
    for (final item in [
      ('sensitive', 6),
      ('balanced', 9),
      ('noiseResistant', 13),
    ]) {
      final starts = <String>[];
      final bytes = <int>[];
      final s = UtteranceSegmenter(
        's',
        onStart: starts.add,
        onSegment: (_, p, _, _) => bytes.addAll(p),
        onFinalize: (_, _) {},
      );
      s.setSensitivity(item.$1);
      for (var i = 1; i < item.$2; i++) {
        s.push(Uint8List(1024)..fillRange(0, 1024, 7), .9, i * 32);
      }
      expect(starts, isEmpty, reason: item.$1);
      s.push(Uint8List(1024)..fillRange(0, 1024, 7), .9, item.$2 * 32);
      expect(starts.length, 1, reason: item.$1);
      for (var i = 1; i <= 23; i++) {
        s.push(Uint8List(1024), 0, (item.$2 + i) * 32);
      }
      expect(bytes.where((b) => b == 7).length, item.$2 * 1024);
    }
  });
  test(
    'probability thresholds differ and live update keeps current sentence',
    () {
      for (final item in [
        ('sensitive', 1),
        ('balanced', 0),
        ('noiseResistant', 0),
      ]) {
        final starts = <String>[];
        final s = UtteranceSegmenter(
          's',
          onStart: starts.add,
          onSegment: (_, _, _, _) {},
          onFinalize: (_, _) {},
        );
        s.setSensitivity(item.$1);
        for (var i = 1; i <= 15; i++) {
          s.push(Uint8List(1024), .65, i * 32);
        }
        expect(starts.length, item.$2);
      }
      final segments = <int>[];
      final finals = <String>[];
      final s = UtteranceSegmenter(
        's',
        onStart: (_) {},
        onSegment: (_, p, _, _) => segments.add(p.length),
        onFinalize: (id, _) => finals.add(id),
      );
      for (var i = 1; i <= 6; i++) {
        s.push(Uint8List(1024), .65, i * 32);
      }
      s.setSensitivity('noiseResistant');
      for (var i = 7; i <= 40; i++) {
        s.push(Uint8List(1024), .65, i * 32);
      }
      expect(segments, isNotEmpty);
      // Streaming packets are expected; changing the requested sensitivity must
      // not turn the current .65-probability speech into a completed sentence.
      expect(finals, isEmpty);
    },
  );
  test(
    'invalid values default; idle exact boundary, false and runtime duration',
    () {
      for (final value in [null, 0, 121, -1, 1.5, '20', 1 << 50]) {
        expect(VoicePreferences.minutes(value), 10);
      }
      for (final value in [null, 'unknown', 2]) {
        expect(VoicePreferences.sensitivity(value), 'sensitive');
      }
      expect(VoicePreferences.expired(true, 100, 60100, 1), true);
      expect(VoicePreferences.expired(true, 100, 60099, 1), false);
      expect(VoicePreferences.expired(false, 100, 999999999, 1), false);
      expect(VoicePreferences.expired(true, 100, 120100, 10), false);
      expect(VoicePreferences.expired(true, 100, 120100, 2), true);
    },
  );
}
