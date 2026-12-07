import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/voice/recovery_worker.dart';

void main() {
  test('32MiB budget and delayed storage do not stall capture isolate heartbeat', () async {
    final dir = Directory.systemTemp.createTempSync('voice-32m-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final file = File('${dir.path}/call.json');
    final worker = await RecoveryWorker.open(
      file,
      maxBytes: 32 * 1024 * 1024,
      testWriteDelayMs: 80,
    );
    var ticks = 0, maxGap = 0;
    final clock = Stopwatch()..start();
    var last = clock.elapsedMilliseconds;
    final heartbeat = Timer.periodic(const Duration(milliseconds: 5), (_) {
      final now = clock.elapsedMilliseconds;
      final gap = now - last;
      if (gap > maxGap) maxGap = gap;
      last = now;
      ticks++;
    });
    final audio = 'A' * 750000;
    try {
      for (var i = 0; i < 43; i++) {
        await worker.stage({
          'type': 'utterance',
          'utteranceId': 's:1',
          'chunkIndex': i,
          'audio': audio,
        });
      }
      final before = file.lengthSync();
      await worker.stage({
        'type': 'playback_progress',
        'responseId': 'r',
        'sequence': 0,
        'playedBytes': 480,
      });
      final progressWrite = file.lengthSync() - before;
      final receipt = {
        'budgetBytes': 32 * 1024 * 1024,
        'utteranceChunks': 43,
        'chunkPayloadBytes': 750000,
        'injectedWriteDelayMs': 80,
        'elapsedMs': clock.elapsedMilliseconds,
        'heartbeatPeriodMs': 5,
        'heartbeatTicks': ticks,
        'maxHeartbeatGapMs': maxGap,
        'journalPhysicalBytes': file.lengthSync(),
        'incrementalProgressBytes': progressWrite,
      };
      final output = File(
        '${Directory.current.parent.path}/.runtime/voice-chaos/storage-worker-receipt.json',
      );
      output.parent.createSync(recursive: true);
      output.writeAsStringSync(jsonEncode(receipt), flush: true);
      stdout.writeln('VOICE_STORAGE_MEASUREMENT ${jsonEncode(receipt)}');

      expect(ticks, greaterThan(100));
      expect(
        maxGap,
        lessThan(250),
        reason: 'reserve 70ms below the 320ms capture stall deadline under concurrent builds',
      );
      expect(progressWrite, lessThan(4096));
    } finally {
      heartbeat.cancel();
      await worker.close();
    }
    final reopened = await RecoveryWorker.open(
      file,
      maxBytes: 32 * 1024 * 1024,
    );
    expect(
      (await reopened.pending()).where((m) => m['type'] == 'utterance').length,
      43,
    );
    await reopened.stage({
      'type': 'playback_progress',
      'responseId': 'r',
      'sequence': 0,
      'playedBytes': 960,
    });
    await reopened.close();
  }, timeout: const Timeout(Duration(seconds: 60)));
}
