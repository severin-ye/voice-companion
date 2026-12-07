import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

/// Serializes encrypted-storage mutations, but never holds the lock over HTTP.
/// A receipt removes only the exact revision that was sent to the server.
class PendingSessionEnds {
  PendingSessionEnds({required this.read, required this.write});
  final Future<String?> Function() read;
  final Future<void> Function(String) write;
  Future<void> _serial = Future.value();
  static int _revision = 0;

  Future<T> _locked<T>(Future<T> Function() action) {
    final result = _serial.then((_) => action());
    _serial = result.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    return result;
  }

  Future<List<Map<String, dynamic>>> _load() async =>
      (jsonDecode(await read() ?? '[]') as List)
          .map((v) => Map<String, dynamic>.from(v as Map))
          .toList();

  Future<List<Map<String, dynamic>>> snapshot() => _locked(_load);

  /// Returns failures belonging to the authenticated service only. Unmatched
  /// historical markers remain recoverable, without sending their old cookies.
  Future<bool> synchronize({
    required Map<String, dynamic> current,
    required http.Client client,
  }) async {
    final origin = Uri.tryParse('${current['origin'] ?? ''}');
    if (origin == null || !_safeOrigin(origin) || current['cookie'] == null) {
      return false;
    }
    var failed = false;
    for (final item in (await snapshot()).reversed) {
      final saved = Uri.tryParse('${item['origin'] ?? ''}');
      final identity = item['dataIdentity'];
      final known = identity is String && identity.isNotEmpty;
      if (saved == null || !_safeOrigin(saved)) continue;
      if (known && identity != current['dataIdentity']) continue;
      final sameOrigin = saved == origin;
      final sameLocalData =
          known &&
          identity == current['dataIdentity'] &&
          _loopback(saved) &&
          _loopback(origin) &&
          saved.scheme == origin.scheme;
      if (!sameOrigin && !sameLocalData) continue;
      try {
        final request =
            http.Request(
                'POST',
                origin.replace(
                  path:
                      '/api/sessions/${Uri.encodeComponent('${item['sessionId']}')}/end',
                ),
              )
              ..followRedirects = false
              ..headers.addAll({
                'Cookie': '${current['cookie']}',
                'Origin': origin.toString(),
                'Content-Type': 'application/json',
              })
              ..body = jsonEncode({'reason': item['reason']});
        final result = await (() async {
          final response = await client.send(request);
          await response.stream.drain<void>();
          return response.statusCode;
        })().timeout(const Duration(seconds: 10));
        if (result != 200 && result != 202) {
          failed = true;
          continue;
        }
        await acknowledge(item);
      } catch (_) {
        failed = true;
      }
    }
    return failed;
  }

  static bool _loopback(Uri uri) =>
      ['127.0.0.1', 'localhost', '::1'].contains(uri.host);

  static bool _safeOrigin(Uri uri) =>
      uri.host.isNotEmpty &&
      uri.userInfo.isEmpty &&
      !uri.hasQuery &&
      !uri.hasFragment &&
      (uri.path.isEmpty || uri.path == '/') &&
      (uri.scheme == 'https' || uri.scheme == 'http' && _loopback(uri));

  Future<void> save(Map<String, dynamic> item) => _locked(() async {
    final entries = await _load();
    entries.removeWhere(
      (v) =>
          v['origin'] == item['origin'] && v['sessionId'] == item['sessionId'],
    );
    entries.add({
      ...item,
      '_queueRevision':
          '${DateTime.now().microsecondsSinceEpoch}:${++_revision}',
    });
    await write(jsonEncode(entries));
  });

  Future<void> acknowledge(Map<String, dynamic> sent) => _locked(() async {
    final entries = await _load();
    final identity = jsonEncode(sent);
    entries.removeWhere((v) => jsonEncode(v) == identity);
    await write(jsonEncode(entries));
  });
}
