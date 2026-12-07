import 'dart:convert';
import 'dart:io';
import 'dart:math';

/// Flushed incremental transactions, replayed atomically after restart. No credentials.
class RecoveryJournal {
  RecoveryJournal(this.file, {this.maxBytes = 32 * 1024 * 1024}) {
    if (file.existsSync()) {
      final bytesOnDisk = file.readAsBytesSync();
      final logHeader = utf8
          .decode(
            bytesOnDisk.take(min(12, bytesOnDisk.length)).toList(),
            allowMalformed: true,
          )
          .startsWith('{"snapshot":');
      var validLength = bytesOnDisk.length;
      if (logHeader && bytesOnDisk.isNotEmpty && bytesOnDisk.last != 10) {
        validLength = bytesOnDisk.lastIndexOf(10) + 1;
        file.openSync(mode: FileMode.append)
          ..truncateSync(validLength)
          ..closeSync();
      }
      final text = utf8.decode(bytesOnDisk.sublist(0, validLength));
      if (text.startsWith('{"snapshot":')) {
        final lines = text.split('\n');
        if (!text.endsWith('\n')) lines.removeLast();
        _data = Map<String, dynamic>.from(
          (jsonDecode(lines.first) as Map)['snapshot'] as Map,
        );
        for (final line in lines.skip(1)) {
          if (line.isEmpty) continue;
          try {
            _apply(Map<String, dynamic>.from(jsonDecode(line) as Map));
          } on FormatException {
            throw StateError('语音恢复记录损坏，原文件已保留');
          }
        }
        if (!text.endsWith('\n')) {
          final bytes = file.readAsBytesSync();
          final last = bytes.lastIndexOf(10);
          file.openSync(mode: FileMode.append)
            ..truncateSync(last + 1)
            ..closeSync();
        }
      } else {
        _data = Map<String, dynamic>.from(jsonDecode(text) as Map);
        _legacy = true;
      }
    } else {
      _data = {
        'prefix':
            '${DateTime.now().microsecondsSinceEpoch}-${Random.secure().nextInt(1 << 32)}',
        'next': 0,
        'outbox': <dynamic>[],
        'events': <dynamic>[],
        'cancelled': <dynamic>[],
        'after': 0,
      };
    }
    _logicalBytes = utf8.encode(jsonEncode(_data)).length;
    if (file.parent.existsSync()) {
      for (final sibling in file.parent.listSync().whereType<File>()) {
        if (sibling.absolute.path.replaceAll('\\', '/').toLowerCase() ==
                file.absolute.path.replaceAll('\\', '/').toLowerCase() ||
            !sibling.path.endsWith('.json') ||
            sibling.path.endsWith('active.json')) {
          continue;
        }
        try {
          final old = RecoveryJournal._inspect(sibling);
          if (old['ended'] == true &&
              !(old['outbox'] as List).any(
                (m) =>
                    m['type'] == 'utterance' ||
                    m['type'] == 'utterance_finalize',
              )) {
            sibling.deleteSync();
            continue;
          }
        } catch (_) {}
        _siblingsBytes += sibling.lengthSync();
      }
    }
  }
  RecoveryJournal._inspectJournal(this.file) : maxBytes = 128 * 1024 * 1024 {
    _data = {};
  }
  static Map<String, dynamic> _inspect(File file) {
    final text = file.readAsStringSync();
    if (!text.startsWith('{"snapshot":')) {
      return Map<String, dynamic>.from(jsonDecode(text) as Map);
    }
    final journal = RecoveryJournal._inspectJournal(file);
    final lines = text.split('\n');
    if (!text.endsWith('\n')) lines.removeLast();
    journal._data = Map<String, dynamic>.from(
      (jsonDecode(lines.first) as Map)['snapshot'] as Map,
    );
    for (final line in lines.skip(1)) {
      if (line.isEmpty) continue;
      try {
        journal._apply(Map<String, dynamic>.from(jsonDecode(line) as Map));
      } on FormatException {
        break;
      }
    }
    return journal._data;
  }

  final File file;
  final int maxBytes;
  late Map<String, dynamic> _data;
  bool _legacy = false;
  int _logicalBytes = 0, _siblingsBytes = 0;
  String _key(String kind, dynamic value) => kind == 'outbox'
      ? '${value['deliveryId']}'
      : '${value['type']}:${value['responseId']}:${value['sequence'] ?? value['eventId']}';
  void _apply(Map<String, dynamic> patch) {
    for (final key in (patch['unset'] as List? ?? [])) {
      _data.remove(key);
    }
    _data.addAll(Map<String, dynamic>.from(patch['set'] as Map? ?? {}));
    for (final kind in ['outbox', 'events']) {
      final list = _data[kind] as List;
      final remove = List<String>.from(patch['remove$kind'] as List? ?? []);
      list.removeWhere((m) => remove.contains(_key(kind, m)));
      list.addAll(patch['add$kind'] as List? ?? []);
    }
  }

  void _commit(void Function(Map<String, dynamic>) change) {
    final next = Map<String, dynamic>.from(_data);
    for (final key in ['outbox', 'events', 'cancelled', 'completed']) {
      if (_data[key] is List) {
        next[key] = List<dynamic>.from(_data[key] as List);
      }
    }
    change(next);
    final patch = <String, dynamic>{
      'set': <String, dynamic>{},
      'unset': <String>[],
    };
    var delta = 0;
    for (final kind in ['outbox', 'events']) {
      final old = {for (final m in _data[kind] as List) _key(kind, m): m};
      final current = {for (final m in next[kind] as List) _key(kind, m): m};
      final removed = old.keys.where((k) => !current.containsKey(k)).toList(),
          added = current.keys.where((k) => !old.containsKey(k)).toList();
      patch['remove$kind'] = removed;
      patch['add$kind'] = [for (final k in added) current[k]];
      for (final k in removed) {
        delta -= utf8.encode(jsonEncode(old[k])).length;
      }
      for (final k in added) {
        delta += utf8.encode(jsonEncode(current[k])).length;
      }
    }
    for (final key in {..._data.keys, ...next.keys}) {
      if (key == 'outbox' || key == 'events') continue;
      if (identical(_data[key], next[key])) continue;
      final old = jsonEncode(_data[key]), value = jsonEncode(next[key]);
      if (old == value) continue;
      delta += utf8.encode(value).length - utf8.encode(old).length;
      if (next.containsKey(key)) {
        (patch['set'] as Map)[key] = next[key];
      } else {
        (patch['unset'] as List).add(key);
      }
    }
    if (_logicalBytes + delta + _siblingsBytes > maxBytes) {
      throw StateError('语音本地恢复缓存已满，已保存的内容仍保留');
    }
    file.parent.createSync(recursive: true);
    if (!file.existsSync() || _legacy) {
      final seed = File('${file.path}.tmp');
      seed.writeAsStringSync(
        '${jsonEncode({'snapshot': _data})}\n',
        flush: true,
      );
      seed.renameSync(file.path);
      _legacy = false;
    }
    final committedLength = file.lengthSync();
    try {
      file.writeAsStringSync(
        '${jsonEncode(patch)}\n',
        mode: FileMode.append,
        flush: true,
      );
    } catch (_) {
      final output = file.openSync(mode: FileMode.append);
      try {
        output.truncateSync(committedLength);
        output.flushSync();
      } finally {
        output.closeSync();
      }
      rethrow;
    }
    _data = next;
    _logicalBytes += delta;
    if (file.lengthSync() > maxBytes * 2) {
      final temp = File('${file.path}.tmp');
      temp.writeAsStringSync(
        '${jsonEncode({'snapshot': _data})}\n',
        flush: true,
      );
      temp.renameSync(file.path);
    }
  }

  Map<String, dynamic> get summary => {
    'afterEventId': afterEventId,
    'cancelled': cancelled,
    'playback': playback,
    'greeted': greeted,
    'ended': ended,
    'utteranceSequence': utteranceSequence,
    'interruptedCapture': interruptedCapture,
    'completed': _data['completed'] ?? [],
    'captureSuspended': _data['captureSuspended'] == true,
  };

  List<Map<String, dynamic>> get pending => (_data['outbox'] as List)
      .map((v) => Map<String, dynamic>.from(v as Map))
      .toList();
  List<String> get cancelled => List<String>.from(_data['cancelled'] as List);
  int get afterEventId => _data['after'] as int;
  Map<String, dynamic> get playback =>
      Map<String, dynamic>.from(_data['playback'] as Map? ?? {});
  bool get greeted => _data['greeted'] == true;
  Map<String, dynamic>? get interruptedCapture {
    final capture = _data['capture'] as Map?;
    if (capture == null) return null;
    final m = Map<String, dynamic>.from(capture)
      ..remove('audio')
      ..remove('deliveryId')
      ..remove('append')
      ..remove('finalize');
    m['type'] = 'utterance_finalize';
    m['chunkCount'] = (m.remove('chunkIndex') as int) + 1;
    return m;
  }

  void suspendCapture() => _commit((d) {
    d['captureSuspended'] = true;
  });
  bool get ended => _data['ended'] == true;
  int get utteranceSequence => (_data['utteranceSequence'] as int?) ?? 0;
  void reserveUtterance(String id) => _commit((d) {
    d['utteranceSequence'] = int.parse(id.split(':').last);
  });
  String reserveId() {
    late String id;
    _commit((d) {
      id = '${d['prefix']}:${d['next']}';
      d['next'] = (d['next'] as int) + 1;
    });
    return id;
  }

  Map<String, dynamic> stage(Map<String, dynamic> message) {
    late Map<String, dynamic> result;
    _commit((d) {
      result = {...message, 'deliveryId': '${d['prefix']}:${d['next']}'};
      d['next'] = (d['next'] as int) + 1;
      // Progress is cumulative: persist only the newest checkpoint for a chunk.
      if (message['type'] == 'playback_progress') {
        (d['outbox'] as List).removeWhere(
          (v) =>
              v['type'] == 'playback_progress' &&
              v['responseId'] == message['responseId'] &&
              v['sequence'] == message['sequence'],
        );
      }
      (d['outbox'] as List).add(result);
      if (message['type'] == 'greeting') d['greeted'] = true;
      if (message['type'] == 'utterance') d['capture'] = result;
      if (message['type'] == 'utterance_finalize' &&
          (d['capture'] as Map?)?['utteranceId'] == message['utteranceId']) {
        d.remove('capture');
      }
    });
    return result;
  }

  void ack(String id) => _commit(
    (d) => (d['outbox'] as List).removeWhere((m) => m['deliveryId'] == id),
  );
  bool receive(Map<String, dynamic> event) {
    final id = event['eventId'];
    if (id is! int) return true; // Legacy server.
    final replayAudio = event['type'] == 'audio' && event['replayed'] == true;
    final duplicateAudio = (_data['events'] as List).any(
      (e) =>
          e['type'] == 'audio' &&
          e['responseId'] == event['responseId'] &&
          e['sequence'] == event['sequence'],
    );
    if (id <= afterEventId && (!replayAudio || duplicateAudio)) return false;
    _commit((d) {
      d['after'] = max(id, afterEventId);
      if ((event['type'] == 'audio' || event['type'] == 'response_end') &&
          !cancelled.contains(event['responseId']) &&
          !completed('${event['responseId']}')) {
        (d['events'] as List).add(event);
      }
    });
    return true;
  }

  List<Map<String, dynamic>> get cachedPlayback => (_data['events'] as List)
      .where((e) => !cancelled.contains(e['responseId']))
      .map((v) => Map<String, dynamic>.from(v as Map))
      .toList();
  void progress(String response, int sequence, int bytes) => _commit((d) {
    final old = d['playback'] as Map?;
    if (old == null ||
        old['responseId'] != response ||
        sequence > (old['sequence'] as int) ||
        sequence == old['sequence'] && bytes > (old['playedBytes'] as int)) {
      d['playback'] = {
        'responseId': response,
        'sequence': sequence,
        'playedBytes': bytes,
      };
    }
  });
  bool completed(String response) =>
      (_data['completed'] as List? ?? []).contains(response);
  Map<String, dynamic> complete(String response) {
    late Map<String, dynamic> delivery;
    _commit((d) {
      d['completed'] ??= <dynamic>[];
      if (!(d['completed'] as List).contains(response)) {
        (d['completed'] as List).add(response);
      }
      (d['events'] as List).removeWhere((e) => e['responseId'] == response);
      delivery = {
        'type': 'playback_complete',
        'responseId': response,
        'deliveryId': '${d['prefix']}:${d['next']}',
      };
      d['next'] = (d['next'] as int) + 1;
      (d['outbox'] as List).add(delivery);
    });
    return delivery;
  }

  void cancel(String response) => _commit((d) {
    if (!(d['cancelled'] as List).contains(response)) {
      (d['cancelled'] as List).add(response);
    }
    (d['events'] as List).removeWhere((e) => e['responseId'] == response);
  });
  void end() => _commit((d) {
    d['ended'] = true;
    d['events'] = <dynamic>[];
    (d['outbox'] as List).removeWhere(
      (m) => m['type'] != 'utterance' && m['type'] != 'utterance_finalize',
    );
  });
}
