import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:sumoer/voice/vad.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets(
    'real model and native microphone/output lifecycle, no recordings',
    (tester) async {
      const output = String.fromEnvironment('SUMOER_AUDIO_RECEIPT');
      const fixture = String.fromEnvironment('SUMOER_HUMAN_FIXTURE');
      const meterPath = String.fromEnvironment('SUMOER_OUTPUT_METER');
      expect(output, contains('/.runtime/'));
      final vad = SileroVad();
      await vad.initialize();
      var silenceMax = 0.0, toneMax = 0.0, humanMax = 0.0;
      for (var frame = 0; frame < 50; frame++) {
        silenceMax = max(silenceMax, await vad.probability(Uint8List(1024)));
      }
      vad.reset();
      for (var frame = 0; frame < 50; frame++) {
        final pcm = ByteData(1024);
        for (var i = 0; i < 512; i++) {
          pcm.setInt16(
            i * 2,
            (sin(2 * pi * 440 * (frame * 512 + i) / 16000) * 3000).round(),
            Endian.little,
          );
        }
        toneMax = max(toneMax, await vad.probability(pcm.buffer.asUint8List()));
      }
      vad.reset();
      final wav = await File(fixture).readAsBytes();
      var dataOffset = 0, dataLength = 0;
      final header = ByteData.sublistView(wav);
      for (var at = 12; at + 8 < wav.length;) {
        final length = header.getUint32(at + 4, Endian.little);
        if (ascii.decode(wav.sublist(at, at + 4)) == 'data') {
          dataOffset = at + 8;
          dataLength = length;
          break;
        }
        at += 8 + length + (length & 1);
      }
      expect(dataOffset, greaterThan(0));
      for (
        var at = dataOffset;
        at + 1024 <= dataOffset + dataLength;
        at += 1024
      ) {
        humanMax = max(
          humanMax,
          await vad.probability(Uint8List.sublistView(wav, at, at + 1024)),
        );
      }
      expect(silenceMax, lessThan(.05));
      expect(toneMax, lessThan(.1));
      expect(humanMax, greaterThan(.6));
      vad.dispose();
      const channel = MethodChannel('sumoer/audio');
      var captureBytes = 0;
      final diagnostics = <Map<String, dynamic>>[], errors = <String>[];
      final windows = <Map<String, dynamic>>[];
      final bins = <Map<String, dynamic>>[];
      final meter = await Process.start(meterPath, const []);
      final meterReady = Completer<void>();
      final meterOutput = meter.stdout
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .listen((line) {
            final value = Map<String, dynamic>.from(jsonDecode(line) as Map);
            if (value['ready'] == true) {
              meterReady.complete();
            } else {
              bins.add(value);
            }
          });
      unawaited(meter.stderr.drain<void>());
      await meterReady.future.timeout(const Duration(seconds: 5));
      channel.setMethodCallHandler((call) async {
        final event = Map<String, dynamic>.from(call.arguments as Map);
        if (event['type'] == 'capture') {
          captureBytes += (event['pcm'] as Uint8List).length;
        }
        if (event['type'] == 'diagnostics') {
          diagnostics.add(event);
        }
        if (event['type'] == 'error') {
          errors.add('${event['message']}');
        }
      });
      try {
        for (final mode in ['output-only', 'microphone-open']) {
          if (mode == 'microphone-open') {
            await channel.invokeMethod('start');
            await Future<void>.delayed(const Duration(seconds: 3));
          }
          for (final kind in ['ready', 'end', 'search-quick', 'search-deep']) {
            final begin = DateTime.now().millisecondsSinceEpoch;
            await channel.invokeMethod('cue', {
              'kind': kind,
              'gain': kind == 'end'
                  ? 2.295
                  : kind == 'ready'
                  ? 1.1475
                  : kind == 'search-deep'
                  ? 0.765
                  : 0.6075,
            });
            await Future<void>.delayed(const Duration(milliseconds: 2200));
            await channel.invokeMethod('stopCue');
            windows.add({
              'mode': mode,
              'kind': kind,
              'begin': begin,
              'end': DateTime.now().millisecondsSinceEpoch,
            });
            await Future<void>.delayed(const Duration(milliseconds: 250));
          }
        }
      } finally {
        await channel.invokeMethod('stop');
        channel.setMethodCallHandler(null);
        meter.stdin.writeln('stop');
        await meter.stdin.close();
        expect(await meter.exitCode.timeout(const Duration(seconds: 5)), 0);
        await meterOutput.cancel();
        for (final window in windows) {
          final values = bins
              .where(
                (v) =>
                    (v['ms'] as num) >= window['begin'] &&
                    (v['ms'] as num) <= window['end'],
              )
              .map((v) => (v['rmsDb'] as num).toDouble());
          window['maxBinRmsDb'] = values.isEmpty ? -120.0 : values.reduce(max);
        }
        await File(output).writeAsString(
          jsonEncode({
            'silenceMax': silenceMax,
            'toneMax': toneMax,
            'humanMax': humanMax,
            'captureBytes': captureBytes,
            'diagnostics': diagnostics,
            'errors': errors,
            'cueWindows': windows,
            'outputRmsBins': bins,
            'microphoneRecordingSaved': false,
          }),
        );
      }
      expect(captureBytes, greaterThan(16000));
      expect(errors, isEmpty);
      expect(diagnostics, isNotEmpty);
      for (final kind in ['ready', 'end', 'search-quick', 'search-deep']) {
        final before =
            windows.firstWhere(
                  (v) => v['mode'] == 'output-only' && v['kind'] == kind,
                )['maxBinRmsDb']
                as double;
        final after =
            windows.firstWhere(
                  (v) => v['mode'] == 'microphone-open' && v['kind'] == kind,
                )['maxBinRmsDb']
                as double;
        expect(
          before,
          greaterThan(-65),
          reason: '$kind must reach the real speaker endpoint',
        );
        expect(
          (after - before).abs(),
          lessThan(2),
          reason: '$kind opening the microphone must not attenuate output',
        );
      }
    },
    timeout: const Timeout(Duration(seconds: 90)),
  );
}
