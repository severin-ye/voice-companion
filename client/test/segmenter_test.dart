import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/voice/segmenter.dart';

void main() {
  test('clear drops buffered audio without a late upload or finalize', () {
    final parts = <Uint8List>[];
    final finals = <String>[];
    final gate = UtteranceSegmenter(
      'clear',
      onStart: (_) {},
      onSegment: (_, pcm, _, _) => parts.add(pcm),
      onFinalize: (id, _) => finals.add(id),
    );
    for (var i = 1; i <= 8; i++) {
      gate.push(Uint8List.fromList(List.filled(1024, 99)), .9, i * 32);
    }
    expect(parts, isNotEmpty);
    gate.clear();
    parts.clear();
    gate.tick(10000);
    expect(parts, isEmpty);
    expect(finals, isEmpty);
    for (var i = 1; i <= 32; i++) {
      gate.push(
        Uint8List.fromList(List.filled(1024, 1)),
        i <= 10 ? .9 : 0,
        10000 + i * 32,
      );
    }
    gate.tick(12000);
    expect(parts.expand((part) => part), everyElement(1));
    expect(finals, ['clear:2']);
  });
  test('streams during speech with exact ordered PCM and one continuation', () {
    final parts = <Uint8List>[], expected = BytesBuilder();
    final ids = <String>[], finals = <String>[];
    final appends = <bool>[];
    final gate = UtteranceSegmenter(
      'live',
      onStart: (_) {},
      onSegment: (id, pcm, append, _) {
        ids.add(id);
        parts.add(pcm);
        appends.add(append);
      },
      onFinalize: (id, _) => finals.add(id),
    );
    for (var i = 1; i <= 83; i++) {
      final frame = Uint8List.fromList(
        List.generate(1024, (j) => (i + j) % 256),
      );
      expected.add(frame);
      final voice = (i >= 11 && i <= 22) || (i >= 52 && i <= 61);
      gate.push(frame, voice ? .9 : 0, i * 32);
      if (i == 16) {
        expect(parts.length, 1, reason: 'complete prefix uploads at onset');
        expect(parts.first, expected.toBytes());
      }
      if (i == 22) {
        expect(parts.length, 2, reason: 'uploads before speech ends');
        expect(parts.last.length, 6144);
      }
      expect(finals, isEmpty);
    }
    gate.tick(83 * 32 + 500);
    gate.tick(10000);
    expect(parts.expand((part) => part).toList(), expected.takeBytes());
    expect(ids.toSet(), {'live:1'});
    expect(appends.first, isFalse);
    expect(appends.skip(1), everyElement(isTrue));
    expect(finals, ['live:1']);
  });
  test('isolated high probability frames do not interrupt, six sustained frames do', () {
    final starts = <String>[];
    final s = UtteranceSegmenter(
      'session',
      onStart: starts.add,
      onSegment: (_, _, _, _) {},
      onFinalize: (_, _) {},
    );
    for (var i = 1; i <= 20; i++) {
      s.push(Uint8List(1024), i % 2 == 0 ? 0.99 : 0.01, i * 32);
    }
    expect(starts, isEmpty);
    for (var i = 21; i <= 26; i++) {
      s.push(Uint8List(1024), 0.9, i * 32);
    }
    expect(starts, ['session:1']);
  });
  test('prefix retained and finalize uses integer sample clock once', () {
    final lengths = <int>[], endings = <int>[];
    final appends = <bool>[];
    final s = UtteranceSegmenter(
      's',
      onStart: (_) {},
      onSegment: (_, p, a, t) {
        lengths.add(p.length);
        appends.add(a);
        endings.add(t);
      },
      onFinalize: (_, t) {
        endings.add(t);
      },
    );
    for (var i = 1; i <= 20; i++) {
      s.push(Uint8List(1024), 0, i * 32);
    }
    for (var i = 21; i <= 35; i++) {
      s.push(Uint8List(1024), 0.9, i * 32);
    }
    for (var i = 36; i <= 80; i++) {
      s.push(Uint8List(1024), 0, i * 32);
    }
    expect(lengths.first, 16000 + 1024);
    expect(lengths.reduce((a, b) => a + b), 16000 + 32 * 1024);
    expect(appends.first, isFalse);
    expect(appends.skip(1), everyElement(isTrue));
    expect(endings.length, lengths.length + 1);
    expect(endings[endings.length - 2], endings.last);
    s.tick(10000);
    expect(endings.length, lengths.length + 1);
  });
}
