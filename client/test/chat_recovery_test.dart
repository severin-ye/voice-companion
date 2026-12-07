import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/data/chat_recovery.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/app_controller.dart';

void main() {
  test('a terminal receipt is accepted even if its cursor was saved before a crash', () async {
    var calls = 0;
    final api = SumoerApi(
      origin: Uri.parse('https://example.test'),
      token: 'secret',
      client: MockClient((_) async {
        calls++;
        return http.Response(
          '{"type":"done","eventId":3,"text":"already complete"}\n',
          200,
        );
      }),
    );
    try {
      final events = await api.recoverChatStream({
        'requestId': 'same',
        'sessionId': 'old',
        'text': 'original',
        'recoverable': true,
        'afterEventId': 3,
      }, recoveryWindow: const Duration(milliseconds: 50)).toList();
      expect(events.single['type'], 'done');
      expect(calls, 1);
    } finally {
      api.close();
    }
  });
  test('controller persists before sending and restores the same turn after reopen', () async {
    String? disk;
    ChatRecoveryJournal open() => ChatRecoveryJournal(
      read: () async => disk,
      write: (value) async {
        disk = value;
      },
    );
    final journal = open();
    final requests = <Map<String, dynamic>>[];
    final api = SumoerApi(
      origin: Uri.parse('https://example.test'),
      token: 'secret',
      client: MockClient((request) async {
        final body = jsonDecode(request.body) as Map<String, dynamic>;
        requests.add(body);
        expect(disk, contains('fixed-request'));
        return http.Response(
          '{"type":"done","text":"completed","eventId":2}\n',
          200,
        );
      }),
    );
    final scope = '${api.recoveryScope}:store-a';
    await journal.put(scope, {
      'requestId': 'fixed-request',
      'sessionId': 'old-session',
      'payload': {
        'requestId': 'fixed-request',
        'sessionId': 'old-session',
        'text': 'original',
        'recoverable': true,
      },
      'userId': 'u-fixed',
      'answerId': 'a-fixed',
      'answer': 'partial',
    });
    final model = AppController(api: api, chatJournal: open())
      ..health = {
        'ok': true,
        'dataIdentity': 'store-a',
        'conversationRecoveryVersion': 1,
      };
    try {
      await model.resumePendingChat();
      expect(requests.single['requestId'], 'fixed-request');
      expect(model.messages.where((m) => m['role'] == 'user'), hasLength(1));
      expect(model.messages.last['content'], 'completed');
      expect(await open().pending(scope), isEmpty);
    } finally {
      model.dispose();
      api.close();
    }
  });

  test('controller never transmits when local durable save fails', () async {
    var writes = 0;
    final api = SumoerApi(
      origin: Uri.parse('https://example.test'),
      token: 'secret',
      client: MockClient((_) async {
        writes++;
        return http.Response('{}', 200);
      }),
    );
    final model =
        AppController(
            api: api,
            chatJournal: ChatRecoveryJournal(
              read: () async => null,
              write: (_) async => throw const FileSystemException('full'),
            ),
          )
          ..health = {
            'ok': true,
            'dataIdentity': 'a',
            'conversationRecoveryVersion': 1,
          };
    try {
      await model.send('do not lose');
      expect(writes, 0);
      expect(model.error, contains('保存'));
      expect(model.sending, isFalse);
    } finally {
      model.dispose();
      api.close();
    }
  });

  test('disk reopen keeps the same pending request and cancellation', () async {
    final dir = await Directory.systemTemp.createTemp('sumoer-chat-recovery-');
    final file = File('${dir.path}/encrypted-test-fixture.json');
    ChatRecoveryJournal open() => ChatRecoveryJournal(
      read: () async => await file.exists() ? file.readAsString() : null,
      write: (text) => file.writeAsString(text, flush: true),
    );
    try {
      await open().put('service-a', {
        'requestId': 'request-1',
        'payload': {'requestId': 'request-1', 'text': '原话'},
        'answer': '已生成',
      });
      expect(
        (await open().pending('service-a')).single['requestId'],
        'request-1',
      );
      expect(await open().pending('service-b'), isEmpty);
      await open().cancel('service-a', 'request-1');
      expect((await open().pending('service-a')).single['cancelled'], isTrue);
    } finally {
      await dir.delete(recursive: true);
    }
  });

  test('failed disk write does not claim the message was saved', () async {
    final journal = ChatRecoveryJournal(
      read: () async => null,
      write: (_) async => throw const FileSystemException('full'),
    );
    await expectLater(
      journal.put('service-a', {'requestId': 'one'}),
      throwsA(isA<FileSystemException>()),
    );
    expect(await journal.pending('service-a'), isEmpty);
  });

  test(
    'broken journal is preserved rather than overwritten with an empty queue',
    () async {
      var writes = 0;
      final journal = ChatRecoveryJournal(
        read: () async => '{broken',
        write: (_) async {
          writes++;
        },
      );
      await expectLater(journal.pending('one'), throwsFormatException);
      expect(writes, 0);
    },
  );

  test('recovering stream reuses request id after a lost response and resumes its cursor', () async {
    final requests = <Map<String, dynamic>>[];
    final api = SumoerApi(
      origin: Uri.parse('https://example.test'),
      token: 'secret',
      chatRecoveryDelay: const Duration(milliseconds: 1),
      client: MockClient((request) async {
        final body = jsonDecode(request.body) as Map<String, dynamic>;
        requests.add(body);
        if (requests.length == 1) {
          return http.Response(
            '${jsonEncode({'type': 'delta', 'eventId': 1, 'text': '前半句', 'delta': '前半句'})}\n',
            200,
            headers: {'content-type': 'application/x-ndjson; charset=utf-8'},
          );
        }
        return http.Response(
          '${jsonEncode({'type': 'delta', 'eventId': 2, 'text': '前半句后半句', 'delta': '后半句'})}\n${jsonEncode({'type': 'done', 'eventId': 3, 'text': '前半句后半句'})}\n',
          200,
          headers: {'content-type': 'application/x-ndjson; charset=utf-8'},
        );
      }),
    );
    try {
      final events = await api.recoverChatStream({
        'requestId': 'stable-id',
        'sessionId': 's',
        'text': '原话',
        'recoverable': true,
      }, recoveryWindow: const Duration(seconds: 1)).toList();
      expect(requests, hasLength(2));
      expect(requests.map((r) => r['requestId']).toSet(), {'stable-id'});
      expect(requests.last['afterEventId'], 1);
      expect(events.where((e) => e['type'] == 'done').single['text'], '前半句后半句');
    } finally {
      api.close();
    }
  });

  test('recovering stream never retries an invalid credential', () async {
    var writes = 0;
    final api = SumoerApi(
      origin: Uri.parse('https://example.test'),
      token: 'secret',
      chatRecoveryDelay: const Duration(milliseconds: 1),
      client: MockClient((_) async {
        writes++;
        return http.Response('{}', 401);
      }),
    );
    try {
      await expectLater(
        api.recoverChatStream({
          'requestId': 'stable',
          'text': '原话',
          'recoverable': true,
        }, recoveryWindow: const Duration(seconds: 1)).toList(),
        throwsA(isA<SumoerApiException>()),
      );
      expect(writes, 1);
    } finally {
      api.close();
    }
  });
}
