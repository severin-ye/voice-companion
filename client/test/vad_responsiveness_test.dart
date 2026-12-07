import 'dart:async';

import 'package:flutter/foundation.dart';

import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/voice/vad.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('real Silero inference leaves UI heartbeat responsive', () async {
    final vad = SileroVad();
    var ticks = 0;
    final timer = Timer.periodic(
      const Duration(milliseconds: 1),
      (_) => ticks++,
    );
    final watch = Stopwatch()..start();
    try {
      await vad.initialize();
      final initialTicks = ticks, initialMs = watch.elapsedMilliseconds;
      expect(
        initialTicks,
        greaterThan(5),
        reason: 'native model construction must not block UI',
      );
      for (var i = 0; i < 256; i++) {
        expect(await vad.probability(Uint8List(1024)), inInclusiveRange(0, 1));
      }
      debugPrint(
        'Silero heartbeat: initMs=$initialMs initTicks=$initialTicks inferenceMs=${watch.elapsedMilliseconds - initialMs} inferenceTicks=${ticks - initialTicks}',
      );
      expect(
        ticks - initialTicks,
        greaterThan(5),
        reason: '256 native inferences must not starve UI timers',
      );
    } finally {
      timer.cancel();
      vad.dispose();
    }
  });
}
