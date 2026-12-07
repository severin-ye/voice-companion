import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:uuid/uuid.dart';
import 'package:crypto/crypto.dart';

typedef MemorySyncSender = Future<Map<String, dynamic>> Function(
  Map<String, dynamic> request,
);

/// Immutable operation, submitted-request and receipt files preserve every user
/// edit. The original desktop store and immutable backup generations are never
/// changed here. Dependencies prevent a later edit bypassing an earlier conflict.
class MemorySyncJournal {
  MemorySyncJournal({
    required this.userDataRoot,
    required this.storeId,
    required this.dataIdentity,
  }) {
    if (!RegExp(
          r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
        ).hasMatch(storeId) ||
        !RegExp(r'^[0-9a-f]{16}$').hasMatch(dataIdentity)) {
      throw ArgumentError('Invalid source');
    }
  }
  final Directory userDataRoot;
  final String storeId, dataIdentity;
  Directory get directory =>
      Directory('${userDataRoot.path}/server-memory-backups/$storeId/sync');
  Future<void> _tail = Future.value();
  Future<void>? _flushing;
  Future<T> _exclusive<T>(Future<T> Function() action) {
    final result = _tail.then((_) => action());
    _tail = result.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    return result;
  }

  Future<void> _safeRoot() async {
    final chain = <Directory>[];
    var item = directory.absolute;
    while (item.parent.path != item.path) {
      chain.add(item);
      item = item.parent;
    }
    for (final part in chain.reversed) {
      final type = await FileSystemEntity.type(part.path, followLinks: false);
      if (type == FileSystemEntityType.notFound) {
        await part.create();
      } else if (type != FileSystemEntityType.directory) {
        throw StateError('Unsafe local sync path');
      }
    }
  }

  Future<Map<String, dynamic>?> _read(String name) async {
    final file = File('${directory.path}/$name');
    final type = await FileSystemEntity.type(file.path, followLinks: false);
    if (type == FileSystemEntityType.notFound) return null;
    if (type != FileSystemEntityType.file ||
        await file.length() > 32 * 1024 * 1024) {
      throw StateError('Invalid local sync file');
    }
    final value = Map<String, dynamic>.from(
      jsonDecode(await file.readAsString()) as Map,
    );
    if (value['storeId'] != storeId || value['dataIdentity'] != dataIdentity) {
      throw StateError('Sync source mismatch');
    }
    return value;
  }

  Future<void> _once(String name, Map<String, dynamic> value) async {
    await _safeRoot();
    final file = File('${directory.path}/$name');
    if (await FileSystemEntity.type(file.path, followLinks: false) !=
        FileSystemEntityType.notFound) {
      if (await _read(name) == null) {
        throw StateError('Invalid existing sync file');
      }
      return;
    }
    final temp = File('${file.path}.${const Uuid().v4()}.partial');
    try {
      await temp.writeAsString(
        jsonEncode({
          'storeId': storeId,
          'dataIdentity': dataIdentity,
          ...value,
        }),
        flush: true,
      );
      await temp.rename(file.path);
    } finally {
      if (await temp.exists()) await temp.delete();
    }
  }

  Future<List<Map<String, dynamic>>> entries() async {
    await _safeRoot();
    final result = <Map<String, dynamic>>[];
    await for (final file in directory.list(followLinks: false)) {
      final name = file.uri.pathSegments.last;
      if (!RegExp(r'^operation-[0-9a-f-]{36}\.json$').hasMatch(name)) continue;
      final value = await _read(name);
      if (value != null) result.add(value);
    }
    result.sort(
      (a, b) => (a['sequence'] as int).compareTo(b['sequence'] as int),
    );
    return result;
  }

  String _id(Map<String, dynamic> entry) =>
      '${entry['operation']['operationId']}';
  String _target(Map<String, dynamic> entry) =>
      '${entry['operation']['target']}:${entry['operation']['memoryId'] ?? ''}';
  Future<Map<String, dynamic>?> _receipt(String id) =>
      _read('receipt-$id.json');
  Future<bool> _resolved(String id) async =>
      await _read('resolved-$id.json') != null;
  Future<int> pendingCount() async {
    var count = 0;
    for (final entry in await entries()) {
      final id = _id(entry);
      if (!await _resolved(id) && await _receipt(id) == null) count++;
    }
    return count;
  }

  Future<List<Map<String, dynamic>>> conflicts() async {
    final result = <Map<String, dynamic>>[];
    final all = await entries();
    for (final entry in all) {
      final id = _id(entry);
      if (await _resolved(id)) continue;
      final receipt = await _receipt(id);
      if (receipt != null &&
          ['conflict', 'rejected'].contains(receipt['status'])) {
        final chain = all
            .where(
              (item) =>
                  _target(item) == _target(entry) &&
                  (item['sequence'] as int) >= (entry['sequence'] as int),
            )
            .toList();
        result.add({
          ...entry,
          ...receipt,
          'operationId': id,
          if (receipt['conflict'] is Map)
            'conflict': {
              ...Map<String, dynamic>.from(receipt['conflict']),
              'local': chain.last['operation'],
            },
        });
      }
    }
    return result;
  }

  Future<Map<String, dynamic>> _queue(
    Map<String, dynamic> operation, {
    Map<String, dynamic>? baseCard,
    String? predecessorOverride,
  }) async {
    final previous = await entries();
    Map<String, dynamic>? predecessor;
    for (final entry in previous.reversed) {
      if (_target(entry) ==
              '${operation['target']}:${operation['memoryId'] ?? ''}' &&
          !await _resolved(_id(entry))) {
        final bool basedOnDraft;
        if (operation['target'] == 'memory') {
          basedOnDraft = (baseCard?['syncLocalOperationId']) == _id(entry);
        } else {
          basedOnDraft =
              sha256
                  .convert(utf8.encode('${entry['operation']['content']}'))
                  .toString() ==
              operation['baseHash'];
        }
        if (basedOnDraft) predecessor = entry;
        break;
      }
    }
    final id = const Uuid().v4();
    final entry = <String, dynamic>{
      'sequence': previous.isEmpty ? 1 : (previous.last['sequence'] as int) + 1,
      'operation': {
        'operationId': id,
        'createdAt': DateTime.now().toUtc().toIso8601String(),
        ...operation,
      },
      if (predecessor != null && predecessorOverride != 'none')
        'predecessorId': _id(predecessor),
      'baseCard': ?baseCard,
    };
    await _once('operation-$id.json', entry);
    return entry;
  }

  Future<Map<String, dynamic>> queueMemory({
    required String id,
    required int baseVersion,
    required String kind,
    Map<String, dynamic>? card,
    required Map<String, dynamic> baseCard,
  }) => _exclusive(
    () => _queue({
      'target': 'memory',
      'memoryId': id,
      'baseVersion': baseVersion,
      'kind': kind,
      'card': ?card,
    }, baseCard: baseCard),
  );
  Future<Map<String, dynamic>> queuePersona({
    required String baseHash,
    required String content,
  }) => _exclusive(
    () => _queue({
      'target': 'persona',
      'kind': 'update',
      'baseHash': baseHash,
      'content': content,
    }),
  );
  Future<void> flush(MemorySyncSender send) =>
      _flushing ??= _flush(send).whenComplete(() => _flushing = null);
  Future<void> _flush(MemorySyncSender send) async {
    for (final entry in await entries()) {
      final id = _id(entry);
      if (await _resolved(id) || await _receipt(id) != null) continue;
      Map<String, dynamic>? prior;
      if (entry['predecessorId'] != null) {
        prior = await _receipt('${entry['predecessorId']}');
        if (prior?['status'] != 'applied') continue;
      }
      try {
        var submitted = await _read('submitted-$id.json');
        if (submitted == null) {
          final operation = Map<String, dynamic>.from(
            entry['operation'] as Map,
          );
          if (prior != null && prior['record'] is Map) {
            if (operation['target'] == 'memory') {
              operation['baseVersion'] = prior['record']['version'];
            } else {
              operation['baseHash'] = prior['record']['hash'];
            }
          }
          await _once('submitted-$id.json', {
            'request': {
              'schemaVersion': 1,
              'storeId': storeId,
              'dataIdentity': dataIdentity,
              'operation': operation,
            },
          });
          submitted = await _read('submitted-$id.json');
        }
        final receipt = await send(
          Map<String, dynamic>.from(submitted!['request'] as Map),
        );
        if (receipt['operationId'] != id ||
            !['applied', 'conflict', 'rejected'].contains(receipt['status'])) {
          throw StateError('Invalid sync receipt');
        }
        await _once('receipt-$id.json', receipt);
      } catch (_) {
        return;
      } // The exact submitted request remains durable for retry.
    }
  }

  Future<void> resolve(String operationId, bool useLocal) => _exclusive(
    () async {
      final all = await entries();
      final selected = all.where((entry) => _id(entry) == operationId).first;
      final receipt = await _receipt(operationId);
      if (receipt == null ||
          !['conflict', 'rejected'].contains(receipt['status']) ||
          await _resolved(operationId)) {
        throw StateError('No unresolved conflict');
      }
      final chain = all
          .where(
            (entry) =>
                _target(entry) == _target(selected) &&
                (entry['sequence'] as int) >= (selected['sequence'] as int),
          )
          .toList();
      if (useLocal) {
        final last = Map<String, dynamic>.from(chain.last['operation'] as Map);
        final remote = receipt['conflict']?['remote'];
        if (remote is! Map) {
          throw StateError('Refresh required before resolving rejected edit');
        }
        last.remove('operationId');
        last.remove('createdAt');
        if (last['target'] == 'memory') {
          last['baseVersion'] = remote['version'];
        } else {
          last['baseHash'] = remote['hash'];
        }
        final replacement = await _queue(
          last,
          baseCard: chain.last['baseCard'] is Map
              ? Map<String, dynamic>.from(chain.last['baseCard'])
              : null,
          predecessorOverride: 'none',
        );
        // Store the replacement before retiring the chain. A crash can leave an
        // extra conflict, never erase the user's last draft.
        for (final entry in chain) {
          await _once('resolved-${_id(entry)}.json', {
            'choice': 'local',
            'replacement': _id(replacement),
          });
        }
      } else {
        for (final entry in chain) {
          await _once('resolved-${_id(entry)}.json', {'choice': 'remote'});
        }
      }
    },
  );
  Future<Map<String, dynamic>> projectView(
    Map<String, dynamic> base, {
    String? authoritativePersona,
  }) async {
    final view = Map<String, dynamic>.from(jsonDecode(jsonEncode(base)) as Map);
    if (authoritativePersona != null) view['persona'] = authoritativePersona;
    final cards = <String, Map<String, dynamic>>{
      for (final item in (view['memories'] as List? ?? []))
        '${item['id']}': Map<String, dynamic>.from(item),
    };
    for (final entry in await entries()) {
      final id = _id(entry);
      if (await _resolved(id)) continue;
      final op = entry['operation'] as Map, receipt = await _receipt(id);
      if (receipt?['status'] == 'applied' &&
          (view['syncAppliedOperationIds'] as List? ?? []).contains(id)) {
        continue;
      }
      if (op['target'] == 'persona') {
        // An online read is newer authority than an old backup. Keep actual
        // pending/conflicting drafts, but never replay acknowledged old edits.
        if (authoritativePersona != null && receipt?['status'] == 'applied') {
          continue;
        }
        if (receipt?['status'] == 'applied' &&
            view['persona'] == receipt?['record']?['content']) {
          continue;
        }
        view['persona'] = op['content'];
        continue;
      }
      final memoryId = '${op['memoryId']}', current = cards[memoryId];
      final version = (current?['record']?['version'] as num?)?.toInt() ?? 0;
      final applied = (receipt?['record']?['version'] as num?)?.toInt();
      if (receipt?['status'] == 'applied' &&
          applied != null &&
          version >= applied) {
        continue;
      }
      if (op['kind'] == 'delete') {
        cards.remove(memoryId);
        continue;
      }
      final card = Map<String, dynamic>.from(
        current ?? (entry['baseCard'] as Map? ?? {}),
      );
      final edit = Map<String, dynamic>.from(op['card'] as Map);
      final record = Map<String, dynamic>.from(card['record'] as Map? ?? {});
      final sources = List<dynamic>.from(record['sources'] as List? ?? []);
      final text = '标题：${edit['title']}\n内容：${edit['content']}';
      sources.add({
        'turnId': 'sync:$id',
        'role': 'user',
        'quote': text,
        'original': text,
        'sourceVersion': 1,
        'at': op['createdAt'],
      });
      cards[memoryId] = {
        ...card,
        ...edit,
        'id': memoryId,
        'memory': text,
        'syncPending': receipt?['status'] != 'applied',
        'syncLocalOperationId': id,
        'record': {
          ...record,
          'memory': text,
          'sources': sources,
          'version': version + 1,
        },
      };
    }
    view['memories'] = cards.values.toList();
    return view;
  }

  Future<void> saveView(Map<String, dynamic> view) => _exclusive(() async {
    final name =
        'view-${DateTime.now().microsecondsSinceEpoch}-${const Uuid().v4()}.json';
    await _once(name, {'view': view});
    final names = <String>[];
    await for (final entity in directory.list(followLinks: false)) {
      final file = entity.uri.pathSegments.last;
      if (RegExp(r'^view-[0-9]+-[0-9a-f-]{36}\.json$').hasMatch(file)) {
        names.add(file);
      }
    }
    names.sort();
    for (final file in names.take(names.length > 3 ? names.length - 3 : 0)) {
      if (await _read(file) != null) {
        await File('${directory.path}/$file').delete();
      }
    }
  });
  Future<Map<String, dynamic>?> loadView() async {
    await _safeRoot();
    final names = <String>[];
    await for (final entity in directory.list(followLinks: false)) {
      final name = entity.uri.pathSegments.last;
      if (RegExp(r'^view-[0-9]+-[0-9a-f-]{36}\.json$').hasMatch(name)) {
        names.add(name);
      }
    }
    names.sort();
    for (final name in names.reversed) {
      try {
        final value = await _read(name);
        if (value?['view'] is Map) {
          return Map<String, dynamic>.from(value!['view']);
        }
      } catch (_) {}
    }
    return null;
  }
}
