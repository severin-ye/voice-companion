import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/voice/recovery_journal.dart';

void main() {
  test(
    'chaos replay below receive cursor remains durably cached exactly once',
    () {
      final dir = Directory.systemTemp.createTempSync('replayed-b-');
      addTearDown(() => dir.deleteSync(recursive: true));
      final file = File('${dir.path}/call.json');
      var j = RecoveryJournal(file);
      j.receive({'type': 'status', 'eventId': 20});
      final b = {
        'type': 'audio',
        'eventId': 10,
        'replayed': true,
        'responseId': 'B',
        'sequence': 0,
        'audio': 'AAAA',
      };
      j.receive(b);
      j.receive(b);
      j.receive({'type': 'response_end', 'eventId': 21, 'responseId': 'B'});
      j = RecoveryJournal(file);
      expect(j.cachedPlayback.where((m) => m['type'] == 'audio').length, 1);
      expect(j.afterEventId, 21);
    },
  );
  test(
    'chaos completion atomically includes a durable completion delivery',
    () {
      final dir = Directory.systemTemp.createTempSync('complete-atomic-');
      addTearDown(() => dir.deleteSync(recursive: true));
      final file = File('${dir.path}/call.json');
      var j = RecoveryJournal(file);
      j.complete('r');
      j = RecoveryJournal(file);
      expect(j.completed('r'), true);
      expect(
        j.pending.any(
          (m) => m['type'] == 'playback_complete' && m['responseId'] == 'r',
        ),
        true,
      );
    },
  );
  test('chaos ended acknowledged sibling is reclaimable while unacked sibling is retained', () {
    final dir = Directory.systemTemp.createTempSync('voice-prune-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final ended = File('${dir.path}/ended.json'),
        pending = File('${dir.path}/pending.json');
    RecoveryJournal(ended).end();
    RecoveryJournal(pending).stage({'type': 'utterance', 'audio': 'AAAA'});
    RecoveryJournal(File('${dir.path}/new.json')).stage({'type': 'greeting'});
    expect(ended.existsSync(), false);
    expect(pending.existsSync(), true);
  });

  test(
    'reopens durable ordered deliveries and late ack cannot delete new work',
    () {
      final dir = Directory.systemTemp.createTempSync('voice-recovery-');
      addTearDown(() => dir.deleteSync(recursive: true));
      var journal = RecoveryJournal(
        File('${dir.path}/call.json'),
        maxBytes: 100000,
      );
      final first = journal.stage({'type': 'utterance', 'audio': 'a'});
      final second = journal.stage({'type': 'utterance_finalize'});
      journal = RecoveryJournal(
        File('${dir.path}/call.json'),
        maxBytes: 100000,
      );
      expect(journal.pending.map((m) => m['deliveryId']), [
        first['deliveryId'],
        second['deliveryId'],
      ]);
      journal.ack('${first['deliveryId']}');
      journal.ack('${first['deliveryId']}');
      expect(journal.pending.single['deliveryId'], second['deliveryId']);
      expect(
        journal.stage({'type': 'greeting'})['deliveryId'],
        isNot(first['deliveryId']),
      );
    },
  );
  test('received audio survives reopen; cancellation and actual playback survive too', () {
    final dir = Directory.systemTemp.createTempSync('voice-output-');
    addTearDown(() => dir.deleteSync(recursive: true));
    var journal = RecoveryJournal(File('${dir.path}/call.json'));
    expect(
      journal.receive({
        'type': 'audio',
        'eventId': 1,
        'responseId': 'r',
        'sequence': 0,
        'audio': 'AAAA',
      }),
      true,
    );
    expect(
      journal.receive({
        'type': 'audio',
        'eventId': 1,
        'responseId': 'r',
        'sequence': 0,
        'audio': 'AAAA',
      }),
      false,
    );
    journal.progress('r', 0, 2);
    journal.cancel('r');
    journal = RecoveryJournal(File('${dir.path}/call.json'));
    expect(journal.afterEventId, 1);
    expect(journal.cancelled, contains('r'));
    expect(journal.cachedPlayback, isEmpty);
    expect(journal.playback['playedBytes'], 2);
    journal.complete('done');
    expect(
      RecoveryJournal(File('${dir.path}/call.json')).completed('done'),
      true,
    );
  });
  test('acknowledged partial capture reopens with an exact final marker and no second greeting', () {
    final dir = Directory.systemTemp.createTempSync('voice-partial-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final file = File('${dir.path}/call.json');
    var journal = RecoveryJournal(file);
    final greeting = journal.stage({'type': 'greeting'});
    journal.ack('${greeting['deliveryId']}');
    journal.reserveUtterance('session:7');
    final chunk = journal.stage({
      'type': 'utterance',
      'utteranceId': 'session:7',
      'chunkIndex': 3,
      'audio': 'AAAA',
      'endedAt': 50,
    });
    journal.ack('${chunk['deliveryId']}');
    journal = RecoveryJournal(file);
    expect(journal.greeted, true);
    expect(journal.utteranceSequence, 7);
    expect(journal.interruptedCapture, {
      'type': 'utterance_finalize',
      'utteranceId': 'session:7',
      'chunkCount': 4,
      'endedAt': 50,
    });
    journal.stage(journal.interruptedCapture!);
    expect(RecoveryJournal(file).interruptedCapture, isNull);
  });
  test(
    'torn UTF8 transaction is ignored and subsequent ack stays replayable',
    () {
      final dir = Directory.systemTemp.createTempSync('voice-torn-');
      addTearDown(() => dir.deleteSync(recursive: true));
      final file = File('${dir.path}/call.json');
      var j = RecoveryJournal(file);
      final message = j.stage({'type': 'greeting'});
      file.writeAsBytesSync(
        [123, 34, 0xe4, 0xb8],
        mode: FileMode.append,
        flush: true,
      );
      j = RecoveryJournal(file);
      expect(j.pending.length, 1);
      j.ack('${message['deliveryId']}');
      expect(RecoveryJournal(file).pending, isEmpty);
    },
  );
  test('capacity failure preserves prior durable work', () {
    final dir = Directory.systemTemp.createTempSync('voice-full-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final file = File('${dir.path}/call.json');
    final journal = RecoveryJournal(file, maxBytes: 1000);
    journal.stage({'type': 'greeting'});
    expect(() => journal.stage({'audio': 'x' * 2000}), throwsStateError);
    expect(RecoveryJournal(file).pending.length, 1);
  });
}
