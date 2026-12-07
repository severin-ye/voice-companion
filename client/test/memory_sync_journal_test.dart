import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/data/memory_sync.dart';

const store = '11111111-1111-4111-8111-111111111111';
void main() {
  late Directory root;
  late MemorySyncJournal journal;
  setUp(() async {
    root = await Directory.systemTemp.createTemp('sumoer-sync-');
    journal = MemorySyncJournal(
      userDataRoot: root,
      storeId: store,
      dataIdentity: '0123456789abcdef',
    );
  });
  tearDown(() async {
    await root.delete(recursive: true);
  });
  Map<String, dynamic> base() => {
    'memories': [
      {
        'id': 'a',
        'title': '原标题',
        'content': '原来的长期偏好',
        'kind': 'preference',
        'record': {
          'id': 'a',
          'version': 3,
          'memory': '原来的长期偏好',
          'sources': [
            {'original': '原话证据'},
          ],
        },
      },
    ],
    'persona': '原来人设',
    'versions': {},
  };
  Future<Map<String, dynamic>> edit(String text) async {
    final current =
        ((await journal.projectView(base()))['memories'] as List).first;
    return journal.queueMemory(
      id: 'a',
      baseVersion: current['record']['version'],
      kind: 'update',
      card: {'title': '修改标题', 'content': text, 'kind': 'preference'},
      baseCard: Map<String, dynamic>.from(current),
    );
  }

  test('online authority replaces old backup and applied persona; offline and unresolved drafts survive', () async {
    await journal.queuePersona(baseHash: 'a' * 64, content: '旧电脑修改');
    await journal.flush(
      (req) async => {
        'operationId': req['operation']['operationId'],
        'status': 'applied',
        'record': {'content': '旧电脑修改', 'hash': 'b' * 64},
      },
    );
    expect(
      (await journal.projectView(
        base(),
        authoritativePersona: '服务器最新正文',
      ))['persona'],
      '服务器最新正文',
    );
    expect((await journal.projectView(base()))['persona'], '旧电脑修改');
    await journal.queuePersona(baseHash: 'b' * 64, content: '未提交草稿');
    expect(
      (await journal.projectView(
        base(),
        authoritativePersona: '服务器最新正文',
      ))['persona'],
      '未提交草稿',
    );
    await journal.flush(
      (req) async => {
        'operationId': req['operation']['operationId'],
        'status': 'conflict',
        'conflict': {
          'local': req['operation'],
          'remote': {'content': '服务器最新正文', 'hash': 'c' * 64},
        },
      },
    );
    expect(
      (await journal.projectView(
        base(),
        authoritativePersona: '服务器最新正文',
      ))['persona'],
      '未提交草稿',
    );
    expect((await journal.conflicts()).single['status'], 'conflict');
  });

  test(
    'offline edit survives restart with original evidence and projected text',
    () async {
      await journal.saveView(base());
      await edit('电脑离线修改的长期偏好');
      final again = MemorySyncJournal(
        userDataRoot: root,
        storeId: store,
        dataIdentity: '0123456789abcdef',
      );
      expect(await again.pendingCount(), 1);
      final projected = await again.projectView((await again.loadView())!);
      expect((projected['memories'] as List).first['content'], '电脑离线修改的长期偏好');
      expect(
        (projected['memories'] as List)
            .first['record']['sources']
            .first['original'],
        '原话证据',
      );
    },
  );
  test('lost response retries exact same operation, then dependent edit uses actual receipt version', () async {
    await edit('第一次修改的偏好');
    await edit('第二次修改的偏好');
    final sent = <Map<String, dynamic>>[];
    var fail = true;
    Future<Map<String, dynamic>> send(Map<String, dynamic> req) async {
      sent.add(req);
      if (fail) {
        fail = false;
        throw const SocketException('offline');
      }
      return {
        'operationId': req['operation']['operationId'],
        'status': 'applied',
        'record': {'version': sent.length + 2},
      };
    }

    await journal.flush(send);
    expect(await journal.pendingCount(), 2);
    await journal.flush(send);
    expect(await journal.pendingCount(), 0);
    expect(sent[0], sent[1]);
    expect(sent[2]['operation']['baseVersion'], 4);
  });
  test('conflict blocks dependent edits and explicit resolution preserves both versions', () async {
    await edit('第一版电脑修改');
    await edit('最后一版电脑修改');
    var sent = 0;
    await journal.flush((req) async {
      sent++;
      return {
        'operationId': req['operation']['operationId'],
        'status': 'conflict',
        'conflict': {
          'local': req['operation'],
          'remote': {'id': 'a', 'version': 8, 'memory': '手机修改内容'},
        },
      };
    });
    expect(sent, 1);
    final conflicts = await journal.conflicts();
    expect(conflicts, hasLength(1));
    expect(conflicts.first['conflict']['local']['card']['content'], '最后一版电脑修改');
    await journal.resolve('${conflicts.first['operationId']}', true);
    await journal.flush((req) async {
      expect(req['operation']['baseVersion'], 8);
      expect(req['operation']['card']['content'], '最后一版电脑修改');
      return {
        'operationId': req['operation']['operationId'],
        'status': 'applied',
        'record': {'version': 9},
      };
    });
    expect(await journal.conflicts(), isEmpty);
    expect(await journal.pendingCount(), 0);
    expect(await journal.entries(), hasLength(3));
  });
  test(
    'accepting remote preserves raw offline attempts and removes their overlay',
    () async {
      await edit('电脑要保留的原始修改');
      await journal.flush(
        (req) async => {
          'operationId': req['operation']['operationId'],
          'status': 'conflict',
          'conflict': {
            'local': req['operation'],
            'remote': {'id': 'a', 'version': 4, 'memory': '服务器新内容'},
          },
        },
      );
      final c = (await journal.conflicts()).single;
      await journal.resolve(c['operationId'], false);
      expect(await journal.conflicts(), isEmpty);
      expect(await journal.entries(), hasLength(1));
      expect(
        (await journal.projectView(base()))['memories'].first['content'],
        '原来的长期偏好',
      );
    },
  );
  test('unrelated targets continue when one target conflicts and malformed response stays pending', () async {
    await edit('冲突的一条记忆');
    await journal.queuePersona(baseHash: 'a' * 64, content: '电脑上的新人设');
    await journal.flush(
      (req) async => req['operation']['target'] == 'memory'
          ? {
              'operationId': req['operation']['operationId'],
              'status': 'conflict',
              'conflict': {
                'local': req['operation'],
                'remote': {'version': 4},
              },
            }
          : {'operationId': 'wrong', 'status': 'applied'},
    );
    expect(await journal.pendingCount(), 1);
    expect(await journal.conflicts(), hasLength(1));
  });
  test('captured applied edits never resurrect a later remote deletion or overwrite a later persona edit', () async {
    final card = await edit('电脑曾经提交过的内容');
    final p = await journal.queuePersona(
      baseHash: 'a' * 64,
      content: '曾经修改的人设',
    );
    await journal.flush(
      (req) async => {
        'operationId': req['operation']['operationId'],
        'status': 'applied',
        'record': req['operation']['target'] == 'memory'
            ? {'version': 4}
            : {'content': '曾经修改的人设', 'hash': 'b' * 64},
      },
    );
    final view = await journal.projectView({
      'memories': [],
      'persona': '手机后来更新的人设',
      'syncAppliedOperationIds': [
        card['operation']['operationId'],
        p['operation']['operationId'],
      ],
    });
    expect(view['memories'], isEmpty);
    expect(view['persona'], '手机后来更新的人设');
  });
  test('a draft based on old server text never inherits another local edit newer base version', () async {
    await edit('先保存的电脑新版本');
    await journal.queueMemory(
      id: 'a',
      baseVersion: 3,
      kind: 'update',
      card: {'title': '旧编辑框', 'content': '打开旧编辑框时写的内容', 'kind': 'preference'},
      baseCard: (base()['memories'] as List).first,
    );
    var count = 0;
    await journal.flush((req) async {
      count++;
      if (count == 2) {
        expect(req['operation']['baseVersion'], 3);
        return {
          'operationId': req['operation']['operationId'],
          'status': 'conflict',
          'conflict': {
            'local': req['operation'],
            'remote': {'version': 4},
          },
        };
      }
      return {
        'operationId': req['operation']['operationId'],
        'status': 'applied',
        'record': {'version': 4},
      };
    });
    expect(await journal.conflicts(), hasLength(1));
  });
}
