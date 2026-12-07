import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;
import 'package:crypto/crypto.dart';

import 'lan_tls.dart';

class SumoerApiException implements Exception {
  const SumoerApiException(this.message, {this.statusCode});
  final String message;
  final int? statusCode;
  @override
  String toString() => message;
}

class _RecoverableStreamEnd extends SumoerApiException {
  const _RecoverableStreamEnd() : super('聊天连接提前结束，正在恢复');
}

/// Native client for the existing Node service. The token is an instance access
/// credential; provider API keys remain exclusively on the server.
class SumoerApi {
  SumoerApi({
    required Uri origin,
    required String token,
    http.Client? client,
    String? certificateSha256,
    int? tunnelPort,
    bool allowLoopbackHttp = false,
    this.chatResponseTimeout = const Duration(seconds: 30),
    this.chatIdleTimeout = const Duration(seconds: 90),
    this.chatRecoveryDelay = const Duration(milliseconds: 300),
  }) : origin = validateOrigin(origin, allowLoopbackHttp: allowLoopbackHttp),
       _token = token,
       _certificateSha256 = certificateSha256,
       _tunnelPort = tunnelPort,
       _client = _createClient(origin, certificateSha256, client, tunnelPort),
       _ownsClient = client == null {
    if (token.trim().isEmpty || token.contains(RegExp(r'[\r\n]'))) {
      throw ArgumentError('访问令牌不能为空或包含换行');
    }
  }

  static http.Client _createClient(
    Uri origin,
    String? pin,
    http.Client? client,
    int? tunnelPort,
  ) {
    if (pin != null) {
      if (client != null) {
        throw ArgumentError('Pinned TLS cannot use an injected client');
      }
      return createLanPinnedClient(origin, pin, tunnelPort: tunnelPort);
    }
    if (tunnelPort != null) throw ArgumentError('应用内隧道必须绑定电脑证书');
    return client ?? http.Client();
  }

  final Duration chatResponseTimeout, chatIdleTimeout, chatRecoveryDelay;
  String get recoveryScope => sha256
      .convert(utf8.encode('${origin.toString()}|$_certificateSha256|$_token'))
      .toString();
  final String? _certificateSha256;
  final int? _tunnelPort;
  final Uri origin;
  final String _token;
  final http.Client _client;
  final bool _ownsClient;
  final Set<http.Client> _streams = {};
  bool _closed = false;
  Completer<void>? _memoryBackupAbort;
  http.Client? _memoryBackupClient;

  /// A cancellable binary channel independent of chat transports. The payload
  /// is gzip as file data, never HTTP Content-Encoding (no auto decompression).
  Stream<List<int>> memoryBackupSnapshot() async* {
    _ensureOpen();
    cancelMemoryBackup();
    final abort = Completer<void>();
    _memoryBackupAbort = abort;
    final transport = _ownsClient
        ? _createClient(origin, _certificateSha256, null, _tunnelPort)
        : _client;
    _memoryBackupClient = _ownsClient ? transport : null;
    if (_ownsClient) _streams.add(transport);
    try {
      final request =
          http.AbortableRequest(
              'GET',
              _endpoint('/api/memory-backup/snapshot'),
              abortTrigger: abort.future,
            )
            ..followRedirects = false
            ..headers.addAll(_headers)
            ..headers['Accept'] = 'application/octet-stream'
            ..headers['Accept-Encoding'] = 'identity';
      final response = await transport
          .send(request)
          .timeout(const Duration(seconds: 30));
      if (response.statusCode != 200 ||
          response.headers.containsKey('content-encoding') ||
          response.headers['content-type']?.split(';').first.trim() !=
              'application/octet-stream') {
        throw const SumoerApiException('记忆备份响应无效');
      }
      yield* response.stream.timeout(const Duration(seconds: 30));
    } finally {
      if (identical(_memoryBackupAbort, abort)) {
        _memoryBackupAbort = null;
        _memoryBackupClient = null;
      }
      if (_ownsClient && _streams.remove(transport)) transport.close();
    }
  }

  void cancelMemoryBackup() {
    final abort = _memoryBackupAbort;
    _memoryBackupAbort = null;
    if (abort != null && !abort.isCompleted) abort.complete();
    final transport = _memoryBackupClient;
    _memoryBackupClient = null;
    if (transport != null && _streams.remove(transport)) transport.close();
  }

  static Uri validateOrigin(Uri uri, {bool allowLoopbackHttp = false}) {
    final loopback = const ['localhost', '127.0.0.1', '::1'].contains(uri.host);
    if (!uri.hasAuthority ||
        uri.host.isEmpty ||
        uri.userInfo.isNotEmpty ||
        uri.hasQuery ||
        uri.hasFragment ||
        (uri.path.isNotEmpty && uri.path != '/') ||
        (uri.scheme != 'https' &&
            !(allowLoopbackHttp && loopback && uri.scheme == 'http'))) {
      throw ArgumentError('服务地址须为 HTTPS origin；桌面本机 HTTP 须明确启用');
    }
    return uri.replace(path: '');
  }

  Uri _endpoint(String path) {
    // Uri.parse normalizes dot segments, so inspect the original spelling too.
    final rawSegments = path
        .split('?')
        .first
        .split('/')
        .map(Uri.decodeComponent);
    final relative = Uri.parse(path);
    if (!path.startsWith('/api/') ||
        relative.hasScheme ||
        relative.hasAuthority ||
        relative.hasFragment ||
        path.contains('\\') ||
        rawSegments.any((part) => part == '.' || part == '..') ||
        relative.pathSegments.any(
          (part) =>
              part == '.' ||
              part == '..' ||
              part.contains('/') ||
              part.contains('\\'),
        ) ||
        relative.queryParameters.keys.any(
          (key) => const [
            'access',
            'token',
            'x-sumoer-access',
          ].contains(key.toLowerCase()),
        )) {
      throw ArgumentError('请求路径必须位于当前服务的 /api/ 下，且不可携带访问令牌');
    }
    return origin.resolveUri(relative);
  }

  Map<String, String> get _headers => {
    'Content-Type': 'application/json',
    'X-Sumoer-Access': _token,
    'Cache-Control': 'no-store',
  };

  void _ensureOpen() {
    if (_closed) throw StateError('API client is closed');
  }

  http.Request _makeRequest(
    String path,
    String method,
    Map<String, dynamic>? body,
  ) {
    _ensureOpen();
    final request = http.Request(method, _endpoint(path))
      ..followRedirects = false
      ..headers.addAll(_headers);
    if (body != null) request.body = jsonEncode(body);
    return request;
  }

  Map<String, dynamic> _decode(String body, int status) {
    dynamic parsed;
    try {
      parsed = jsonDecode(body);
    } on FormatException {
      throw SumoerApiException('服务返回了无效响应', statusCode: status);
    }
    if (status < 200 || status >= 300) {
      if (status == 422 &&
          parsed is Map &&
          parsed['code'] == 'memory_rule_rejected') {
        throw SumoerApiException(
          '记忆修改被现有规则拒绝，内容未保存；可查看记忆审核记录',
          statusCode: status,
        );
      }
      // Never echo arbitrary server content, which could contain credentials.
      throw SumoerApiException('请求失败：$status', statusCode: status);
    }
    if (parsed is! Map<String, dynamic>) {
      throw const SumoerApiException('服务响应不是 JSON 对象');
    }
    return parsed;
  }

  Future<Map<String, dynamic>> request(
    String path, {
    String method = 'GET',
    Map<String, dynamic>? body,
  }) async {
    final timeout = Duration(seconds: method == 'GET' ? 20 : 90);
    for (var attempt = 0; ; attempt++) {
      _ensureOpen();
      // A separate retry transport discards a stale pooled socket without
      // interrupting chat or other in-flight requests. Keep the exact TLS pin.
      final fresh = attempt > 0 && _ownsClient;
      final transport = fresh
          ? _createClient(origin, _certificateSha256, null, _tunnelPort)
          : _client;
      if (fresh) _streams.add(transport);
      try {
        final response = await http.Response.fromStream(
          await transport
              .send(_makeRequest(path, method, body))
              .timeout(timeout),
        ).timeout(timeout);
        _ensureOpen();
        return _decode(utf8.decode(response.bodyBytes), response.statusCode);
      } catch (error) {
        _ensureOpen();
        final transportFailure =
            error is SocketException ||
            error is HttpException ||
            error is http.ClientException;
        // Only a body-less idempotent read can be replayed, at most once.
        if (method == 'GET' &&
            body == null &&
            attempt == 0 &&
            transportFailure) {
          continue;
        }
        if (transportFailure || error is TimeoutException) {
          throw const SumoerApiException('连接暂时中断，请稍后重试');
        }
        if (error is CertificatePinException) rethrow;
        if (error is HandshakeException) {
          throw HandshakeException('安全连接未能建立，请检查电脑证书与配对');
        }
        if (error is TlsException) {
          throw TlsException('安全连接未能建立，请检查电脑证书与配对');
        }
        rethrow;
      } finally {
        if (fresh && _streams.remove(transport)) transport.close();
      }
    }
  }

  /// Returns the Cookie request-header value for the native voice WebSocket.
  /// It must be treated as a secret and must never be stored in a URL or log.
  Future<String> pair() async {
    final response = await http.Response.fromStream(
      await _client
          .send(_makeRequest('/api/access', 'POST', {'token': _token}))
          .timeout(const Duration(seconds: 20)),
    ).timeout(const Duration(seconds: 20));
    _decode(utf8.decode(response.bodyBytes), response.statusCode);
    final cookie = response.headers['set-cookie'];
    final match = cookie == null
        ? null
        : RegExp(r'(?:^|,\s*)(sumoer_access_\d+=[^;,\s]+)').firstMatch(cookie);
    if (match == null) throw const SumoerApiException('服务未返回语音配对凭据');
    return match.group(1)!;
  }

  Future<Map<String, dynamic>> lanHost() => request('/api/lan-host');
  Future<Map<String, dynamic>> setLanHost(bool enabled) =>
      request('/api/lan-host', method: 'PUT', body: {'enabled': enabled});
  Future<Map<String, dynamic>> rotateLanHost() =>
      request('/api/lan-host/rotate', method: 'POST', body: {});

  Future<Map<String, dynamic>> health() => request('/api/health');
  Future<Map<String, dynamic>> connection() => request('/api/connection');
  Future<Map<String, dynamic>> history({
    int limit = 200,
    int? beforeId,
  }) => request(
    '/api/history?limit=$limit${beforeId == null ? '' : '&beforeId=$beforeId'}',
  );
  Future<Map<String, dynamic>> memories() => request('/api/memories');
  Future<Map<String, dynamic>> dreams({int limit = 100}) =>
      request('/api/dreams?limit=$limit');
  Future<Map<String, dynamic>> persona() => request('/api/persona');
  Future<Map<String, dynamic>> updatePersona(String content) =>
      request('/api/persona', method: 'PUT', body: {'content': content});
  Future<Map<String, dynamic>> memoryHistory(String id) =>
      request('/api/memories/${Uri.encodeComponent(id)}/history');
  Future<Map<String, dynamic>> updateMemory(
    String id,
    Map<String, dynamic> card,
  ) => request(
    '/api/memories/${Uri.encodeComponent(id)}',
    method: 'PATCH',
    body: card,
  );
  Future<Map<String, dynamic>> deleteMemory(String id) =>
      request('/api/memories/${Uri.encodeComponent(id)}', method: 'DELETE');
  Future<Map<String, dynamic>> importMemories(String text) =>
      request('/api/memories/import', method: 'POST', body: {'text': text});
  Future<Map<String, dynamic>> endSession(
    String sessionId, {
    String reason = 'manual',
  }) => request(
    '/api/sessions/${Uri.encodeComponent(sessionId)}/end',
    method: 'POST',
    body: {'reason': reason},
  );

  Stream<Map<String, dynamic>> chatStream(Map<String, dynamic> payload) {
    final request = _makeRequest('/api/chat/stream', 'POST', payload);
    // Separate native transports prevent cancelling chat from closing history,
    // memory updates, or another conversation. Injected transports stay owned
    // by their caller, and their response subscription is cancelled instead.
    final transport = _ownsClient
        ? _createClient(origin, _certificateSha256, null, _tunnelPort)
        : _client;
    if (_ownsClient) _streams.add(transport);
    StreamSubscription<Map<String, dynamic>>? subscription;
    var cancelled = false;
    var headersExpired = false;
    late StreamController<Map<String, dynamic>> controller;
    void release() {
      if (_ownsClient && _streams.remove(transport)) transport.close();
    }

    controller = StreamController<Map<String, dynamic>>(
      onListen: () async {
        try {
          final response = await transport
              .send(request)
              .then((response) async {
                if (cancelled || headersExpired) {
                  await response.stream.listen(null).cancel();
                }
                return response;
              })
              .timeout(
                chatResponseTimeout,
                onTimeout: () {
                  headersExpired = true;
                  throw TimeoutException('Chat first response timed out');
                },
              );
          if (cancelled) {
            release();
            return;
          }
          if (response.statusCode < 200 || response.statusCode >= 300) {
            await response.stream.listen(null).cancel();
            throw SumoerApiException(
              '请求失败：${response.statusCode}',
              statusCode: response.statusCode,
            );
          }
          subscription =
              decodeChatEvents(
                response.stream.timeout(chatIdleTimeout),
                sse: (response.headers['content-type'] ?? '').contains(
                  'text/event-stream',
                ),
              ).listen(
                (event) {
                  if (!cancelled) controller.add(event);
                },
                onError: (Object error, StackTrace stack) {
                  release();
                  if (!cancelled) {
                    controller.addError(error, stack);
                    controller.close();
                  }
                },
                onDone: () {
                  release();
                  if (!cancelled) controller.close();
                },
                cancelOnError: true,
              );
          if (controller.isPaused) subscription!.pause();
        } catch (error, stack) {
          release();
          if (!cancelled) {
            controller.addError(error, stack);
            await controller.close();
          }
        }
      },
      onPause: () => subscription?.pause(),
      onResume: () => subscription?.resume(),
      onCancel: () async {
        cancelled = true;
        release();
        await subscription?.cancel();
      },
    );
    return controller.stream;
  }

  /// Retries only the negotiated durable API, with the same operation identity.
  /// Receipt lookup and reconnect never manufacture a new conversation turn.
  Stream<Map<String, dynamic>> recoverChatStream(
    Map<String, dynamic> payload, {
    required Duration recoveryWindow,
  }) async* {
    if (payload['recoverable'] != true || payload['requestId'] is! String) {
      throw ArgumentError('Durable recovery requires a stable request ID');
    }
    var cursor = (payload['afterEventId'] as num?)?.toInt() ?? 0;
    DateTime? disconnectedAt;
    var attempt = 0;
    while (!_closed) {
      try {
        var terminal = false;
        await for (final event in chatStream({
          ...payload,
          if (cursor > 0) 'afterEventId': cursor,
        })) {
          final id = (event['eventId'] as num?)?.toInt();
          if (id != null &&
              id <= cursor &&
              event['type'] != 'done' &&
              event['type'] != 'error') {
            continue;
          }
          if (id != null) cursor = id;
          disconnectedAt = null;
          attempt = 0;
          yield event;
          if (event['type'] == 'done' || event['type'] == 'error') {
            terminal = true;
          }
          if (terminal) return;
        }
        throw const _RecoverableStreamEnd();
      } catch (e) {
        final retryable =
            e is _RecoverableStreamEnd ||
            e is SocketException ||
            e is TimeoutException ||
            e is http.ClientException ||
            e is SumoerApiException &&
                (e.statusCode == 408 ||
                    e.statusCode == 429 ||
                    (e.statusCode ?? 0) >= 500);
        if (!retryable || _closed) rethrow;
        disconnectedAt ??= DateTime.now();
        if (DateTime.now().difference(disconnectedAt) >= recoveryWindow) {
          rethrow;
        }
        attempt++;
        final delay = Duration(
          milliseconds: (chatRecoveryDelay.inMilliseconds * attempt).clamp(
            1,
            2000,
          ),
        );
        await Future<void>.delayed(delay);
      }
    }
  }

  Future<void> cancelChat(String requestId, String sessionId) async {
    await request(
      '/api/chat/cancel',
      method: 'POST',
      body: {'requestId': requestId, 'sessionId': sessionId},
    );
  }

  void close() {
    if (_closed) return;
    _closed = true;
    cancelMemoryBackup();
    for (final transport in _streams) {
      transport.close();
    }
    _streams.clear();
    if (_ownsClient) _client.close();
  }
}

/// The deployed service emits NDJSON. SSE support accommodates gateways that
/// wrap JSON events in data fields; UTF-8 and lines may split at any byte.
Stream<Map<String, dynamic>> decodeChatEvents(
  Stream<List<int>> bytes, {
  bool sse = false,
}) {
  var terminal = false;
  var failed = false;
  final data = <String>[];
  StreamSubscription<String>? subscription;
  late StreamController<Map<String, dynamic>> controller;
  Map<String, dynamic> parse(String value) {
    final decoded = jsonDecode(value);
    if (decoded is! Map<String, dynamic>) {
      throw const FormatException('聊天事件必须是 JSON 对象');
    }
    if (decoded['type'] == 'done' || decoded['type'] == 'error') {
      terminal = true;
    }
    return decoded;
  }

  void readLine(String line) {
    if (failed) return;
    try {
      if (!sse) {
        if (line.trim().isNotEmpty) controller.add(parse(line));
      } else if (line.isEmpty) {
        if (data.isNotEmpty) {
          controller.add(parse(data.join('\n')));
          data.clear();
        }
      } else if (line.startsWith('data:')) {
        final value = line.substring(5);
        data.add(value.startsWith(' ') ? value.substring(1) : value);
      }
    } catch (error, stack) {
      failed = true;
      controller.addError(error, stack);
      subscription?.cancel();
      controller.close();
    }
  }

  controller = StreamController<Map<String, dynamic>>(
    onListen: () {
      subscription = bytes
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .listen(
            readLine,
            onError: (Object error, StackTrace stack) {
              failed = true;
              controller.addError(error, stack);
              controller.close();
            },
            onDone: () {
              if (failed) return;
              try {
                if (data.isNotEmpty) controller.add(parse(data.join('\n')));
                if (!terminal) throw const _RecoverableStreamEnd();
              } catch (error, stack) {
                controller.addError(error, stack);
              }
              controller.close();
            },
            cancelOnError: true,
          );
    },
    onPause: () => subscription?.pause(),
    onResume: () => subscription?.resume(),
    onCancel: () => subscription?.cancel(),
  );
  return controller.stream;
}
