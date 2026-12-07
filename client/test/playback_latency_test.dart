import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/voice/playback_latency.dart';
import 'package:sumoer/voice/segmenter.dart';

void main() {
  test('replacement missing a native anchor cannot leave the previous response measurable', () {
    final timing = PlaybackLatency();
    timing.voice('u1', 1000);
    timing.bind('u1', 'r1');
    timing.bind('new-legacy-utterance', 'r2');
    expect(timing.played('r1', 5000), isNull);
  });
  test(
    'same monotonic domain ignores wall-clock offsets and measures once',
    () {
      final timing = PlaybackLatency();
      timing.voice('u1', 1000);
      timing.bind('u1', 'r1');
      expect(timing.played('r1', 5400), 4400);
      expect(timing.played('r1', 5500), isNull);
    },
  );
  test(
    'replacement and late binding cannot attach old response to new speech',
    () {
      final timing = PlaybackLatency();
      timing.voice('u1', 1000);
      timing.voice('u2', 3000);
      timing.bind('u2', 'r2');
      timing.bind('u1', 'r1');
      expect(timing.played('r1', 6000), isNull);
      expect(timing.played('r2', 6000), 3000);
    },
  );
  test(
    'legacy absent native time and cancellation never produce a new metric',
    () {
      final timing = PlaybackLatency();
      timing.voice('u', null);
      timing.bind('u', 'r');
      expect(timing.played('r', 4000), isNull);
      timing.voice('v', 2000);
      timing.bind('v', 's');
      timing.retire('s');
      expect(timing.played('s', 5000), isNull);
    },
  );
  test(
    'segmenter reports last voiced monotonic frame, preserving tail endedAt',
    () {
      int? lastVoice;
      int? ended;
      final gate = UtteranceSegmenter(
        's',
        onStart: (_) {},
        onLastVoice: (_, t) => lastVoice = t,
        onSegment: (_, _, _, t) => ended = t,
        onFinalize: (_, _) {},
      );
      for (var i = 1; i <= 30; i++) {
        gate.push(
          Uint8List(1024),
          i <= 8 ? .9 : 0,
          900000 + i * 32,
          monotonicMs: 1000 + i * 32,
        );
      }
      expect(lastVoice, 1256);
      expect(ended, 900960);
    },
  );
}
