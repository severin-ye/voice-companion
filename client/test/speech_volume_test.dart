import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/voice/call_transport.dart';
import 'package:sumoer/voice/voice_preferences.dart';

class VolumeVoice extends CallTransport {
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
  Future<void> start(Map<String, dynamic> config) async {}
  @override
  Future<void> stop({String reason = 'manual'}) async {}
  @override
  Future<void> preview(String kind, double gain) async {}
  @override
  Future<void> dispose() => changes.close();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('volume validates stored data and supports gain beyond unity', () {
    for (final v in [null, 'loud', double.nan, double.infinity]) {
      expect(VoicePreferences.volume(v), 1);
    }
    expect(VoicePreferences.volume(-1), 0);
    expect(VoicePreferences.volume(9), 3);
    expect(VoicePreferences.volume(2.5), 2.5);
  });
  test('saving volume updates transport and survives restart without touching cues', () async {
    SharedPreferences.setMockInitialValues({});
    final voice = VolumeVoice();
    final first = AppController(voice: voice);
    await first.initialize();
    expect(first.speechVolume, 1);
    final cues = Map.of(first.cues);
    await first.setSpeechVolume(2.5);
    expect(voice.saved?['speechVolume'], 2.5);
    expect(first.cues, cues);
    first.dispose();
    final next = AppController();
    await next.initialize();
    expect(next.speechVolume, 2.5);
    next.dispose();
  });
  test(
    'active native volume wins over stale preferences on UI reattach',
    () async {
      SharedPreferences.setMockInitialValues({'speechVolume': .25});
      final voice = VolumeVoice()
        ..attached = {
          'state': 'connected',
          'config': {'speechVolume': 2.25},
        };
      final m = AppController(voice: voice);
      await m.initialize();
      expect(m.speechVolume, 2.25);
      m.dispose();
    },
  );
  test('late native echo cannot overwrite the latest slider intent', () async {
    SharedPreferences.setMockInitialValues({});
    final voice = VolumeVoice();
    final m = AppController(voice: voice);
    await m.initialize();
    await m.setSpeechVolume(1.5);
    final pending = m.setSpeechVolume(2.5);
    voice.changes.add({
      'event': 'state',
      'state': 'connected',
      'config': {'speechVolume': 1.5},
    });
    await Future<void>.delayed(Duration.zero);
    expect(m.speechVolume, 2.5);
    await pending;
    expect(voice.saved, {'speechVolume': 2.5});
    expect(
      (await SharedPreferences.getInstance()).getDouble('speechVolume'),
      2.5,
    );
    m.dispose();
  });
  for (final width in [320.0, 1000.0]) {
    testWidgets(
      'speech slider works during call and settings at width $width',
      (t) async {
        SharedPreferences.setMockInitialValues({});
        await t.binding.setSurfaceSize(Size(width, 900));
        t.platformDispatcher.textScaleFactorTestValue = 1.5;
        final m = AppController()
          ..health = {'ok': true}
          ..callState = 'connected'
          ..sessionId = 'volume-test';
        final cues = Map.of(m.cues);
        try {
          await t.pumpWidget(SumoerApp(model: m));
          await t.pumpAndSettle();
          final callSlider = find.byKey(
            const ValueKey('speech-volume-slider-call'),
          );
          expect(callSlider, findsOneWidget);
          final callRect = t.getRect(callSlider);
          await t.tapAt(Offset(callRect.right - 24, callRect.center.dy));
          await t.pumpAndSettle();
          expect(m.speechVolume, 3);
          expect(m.callState, 'connected');
          expect(m.cues, cues);
          await t.tap(find.text('设置').last);
          await t.pumpAndSettle();
          final settings = find.byKey(
            const ValueKey('speech-volume-slider-settings'),
          );
          await t.scrollUntilVisible(
            settings,
            180,
            scrollable: find.byType(Scrollable).last,
          );
          await t.pumpAndSettle();
          expect(t.widget<Slider>(settings).value, 3);
          final settingsRect = t.getRect(settings);
          await t.tapAt(Offset(settingsRect.left + 24, settingsRect.center.dy));
          await t.pumpAndSettle();
          expect(m.speechVolume, 0);
          expect(m.callState, 'connected');
          expect(t.takeException(), isNull);
        } finally {
          await t.pumpWidget(const SizedBox.shrink());
          m.dispose();
          await t.binding.setSurfaceSize(null);
          t.platformDispatcher.clearTextScaleFactorTestValue();
        }
      },
    );
  }
}
