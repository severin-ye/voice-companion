// Offline replay through the actual Windows segmenter. Neutral PCM only.
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import '../client/lib/voice/segmenter.dart';

void main(List<String> args) {
  if (args.length != 2) throw ArgumentError('manifest.json new-schedule.json');
  final manifest = File(args[0]);
  final suite = jsonDecode(manifest.readAsStringSync()) as Map<String, dynamic>;
  final schedules = <String, dynamic>{};
  for (final test in suite['cases'] as List<dynamic>) {
    final pcmPath = manifest.parent.uri.resolve(test['pcm'] as String).toFilePath();
    final pcm = File(pcmPath).readAsBytesSync();
    final vad = jsonDecode(File(pcmPath.replaceFirst(RegExp(r'\.pcm$'), '.vad.json')).readAsStringSync());
    final probabilities = vad['probabilities'] as List<dynamic>;
    var now = 0;
    int? lastVoice;
    final packets = <Map<String, dynamic>>[];
    final segmenter = UtteranceSegmenter('offline',
      onStart: (_) {},
      onLastVoice: (_, value) { if (value != null) lastVoice = value; },
      onSegment: (_, bytes, append, endedAt) => packets.add({
        'atMs': now, 'audio': base64Encode(bytes), 'append': append, 'finalize': false,
      }),
      onFinalize: (_, endedAt) => packets.add({'atMs': now, 'finalize': true}),
    );
    for (var index = 0; (index + 1) * 1024 <= pcm.length; index++) {
      now = (index + 1) * 32;
      segmenter.push(Uint8List.sublistView(pcm, index * 1024, (index + 1) * 1024),
        (probabilities[index] as num).toDouble(), 1700000000000 + now, monotonicMs: now);
    }
    if (lastVoice == null || packets.where((p) => p['finalize'] == true).length != 1) {
      throw StateError('Missing grounded voice/end for ${test['id']}');
    }
    schedules[test['id'] as String] = {'lastVoiceAtMs': lastVoice, 'packets': packets};
  }
  final out = File(args[1]);
  if (out.existsSync()) throw StateError('Output exists');
  out.writeAsStringSync(jsonEncode({'mode': 'actual-client-segmenter-replay', 'cases': schedules}));
}
