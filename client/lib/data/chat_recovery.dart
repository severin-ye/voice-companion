import 'dart:async';
import 'dart:convert';

import 'secure_store.dart';

/// The existing platform encryption keeps pending conversation text private.
/// A failed read/write never silently becomes an empty, acknowledged queue.
class ChatRecoveryJournal {
  ChatRecoveryJournal({
    Future<String?> Function()? read,
    Future<void> Function(String)? write,
  }) : _read = read ?? (() => const SecureStore().read(key: 'chatRecovery.v1')),
       _write =
           write ??
           ((value) =>
               const SecureStore().write(key: 'chatRecovery.v1', value: value));

  final Future<String?> Function() _read;
  final Future<void> Function(String) _write;
  Future<void> _serial = Future.value();
  List<Map<String, dynamic>>? _entries;

  Map<String, dynamic> get summary => {
    'loaded': _entries != null,
    'pendingCount': _entries
        ?.where((entry) => entry['cancelled'] != true)
        .length,
  };

  Future<T> _locked<T>(Future<T> Function() action) {
    final next = _serial.then((_) => action());
    _serial = next.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    return next;
  }

  Future<List<Map<String, dynamic>>> _load() async {
    if (_entries != null) return _entries!;
    final raw = await _read();
    if (raw == null) return _entries = [];
    final data = jsonDecode(raw);
    if (data is! Map || data['version'] != 1 || data['entries'] is! List) {
      throw const FormatException('待发送对话记录格式无效，原记录已保留');
    }
    return _entries = (data['entries'] as List).map((e) {
      if (e is! Map || e['scope'] is! String || e['requestId'] is! String) {
        throw const FormatException('待发送对话记录不完整，原记录已保留');
      }
      return Map<String, dynamic>.from(e);
    }).toList();
  }

  Future<void> _save(List<Map<String, dynamic>> entries) async {
    final value = jsonEncode({'version': 1, 'entries': entries});
    if (entries.length > 64 || utf8.encode(value).length > 768 * 1024) {
      throw StateError('待发送对话存储已满，已有内容保留，本次未发送');
    }
    await _write(value);
    _entries = entries;
  }

  Future<List<Map<String, dynamic>>> pending(String scope) => _locked(
    () async => (await _load())
        .where((e) => e['scope'] == scope)
        .map((e) => Map<String, dynamic>.from(jsonDecode(jsonEncode(e)) as Map))
        .toList(),
  );

  Future<void> put(String scope, Map<String, dynamic> entry) =>
      _locked(() async {
        final entries = List<Map<String, dynamic>>.of(await _load());
        final id = entry['requestId'];
        if (id is! String || id.isEmpty) {
          throw ArgumentError('Missing request ID');
        }
        final index = entries.indexWhere(
          (e) => e['scope'] == scope && e['requestId'] == id,
        );
        final value = {...entry, 'scope': scope};
        if (index < 0) {
          entries.add(value);
        } else {
          entries[index] = value;
        }
        await _save(entries);
      });

  Future<void> cancel(String scope, String requestId) => _locked(() async {
    final entries = (await _load())
        .map(
          (e) => e['scope'] == scope && e['requestId'] == requestId
              ? {...e, 'cancelled': true}
              : e,
        )
        .toList();
    await _save(entries);
  });

  Future<void> remove(String scope, String requestId) => _locked(() async {
    await _save(
      (await _load())
          .where((e) => e['scope'] != scope || e['requestId'] != requestId)
          .toList(),
    );
  });
}

class RecoveryPreferences {
  static int window(Object? value) =>
      value is num && value.isFinite ? value.round().clamp(30, 600) : 120;
  static int cache(Object? value) =>
      value is num && value.isFinite ? value.round().clamp(8, 128) : 32;
}
