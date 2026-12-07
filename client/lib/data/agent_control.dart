import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter/services.dart';
import 'package:flutter/scheduler.dart';
import 'package:uuid/uuid.dart';

import '../app_controller.dart';
import '../product_version.dart';

class AgentCommandException implements Exception {
  const AgentCommandException(this.code, this.message);
  final String code, message;
}

/// The AppShell binds these callbacks to its actual state, never a second UI.
class AgentRenderer {
  Future<void> Function(String)? _navigate;
  Future<void> Function()? _renderCurrent;
  String Function()? _currentPage;
  int? _firstFrame, _lastFrame;
  int _errorCount = 0;
  int _frameCount = 0;
  final List<Map<String, dynamic>> _errors = [];

  void bind({
    required Future<void> Function(String) navigate,
    required String Function() currentPage,
    Future<void> Function()? renderCurrent,
  }) {
    _navigate = navigate;
    _currentPage = currentPage;
    _renderCurrent = renderCurrent;
  }

  void unbind() {
    _navigate = null;
    _currentPage = null;
    _renderCurrent = null;
  }

  void recordFrame() {
    _frameCount++;
    final now = DateTime.now().toUtc().millisecondsSinceEpoch;
    _firstFrame ??= now;
    _lastFrame = now;
  }

  void recordError({Object? error, StackTrace? stack}) {
    _errorCount++;
    // Only static method names from our frames; never exception messages,
    // source paths, user content or native credential errors.
    final frames = <String>[];
    for (final line in '$stack'.split('\n')) {
      if (!line.contains('package:sumoer/')) continue;
      final method = RegExp(r'^#\d+\s+([a-zA-Z0-9_.<>]+)').firstMatch(line);
      if (method != null) frames.add(method.group(1)!);
      if (frames.length == 5) break;
    }
    _errors.add({
      'type': error?.runtimeType.toString() ?? 'unknown',
      'appFrames': frames,
    });
    if (_errors.length > 3) _errors.removeAt(0);
  }

  Future<void> renderCurrent() async {
    final callback = _renderCurrent;
    if (callback == null) return;
    final before = _frameCount;
    await callback().timeout(const Duration(seconds: 5));
    if (_frameCount <= before) {
      throw const AgentCommandException('render_failed', 'No fresh frame');
    }
  }

  Map<String, dynamic> get summary => {
    'bound': _navigate != null,
    'currentPage': _currentPage?.call(),
    'firstFrame': _firstFrame != null,
    'firstFrameAt': _firstFrame,
    'paused': !SchedulerBinding.instance.framesEnabled,
    'frameCount': _frameCount,
    'lastFrame': _lastFrame,
    'errorCount': _errorCount,
    'errors': List.of(_errors),
  };

  Future<Map<String, dynamic>> navigate(String page) async {
    if (!const ['call', 'memory', 'history', 'settings'].contains(page)) {
      throw const AgentCommandException('invalid_page', 'Unsupported page');
    }
    final callback = _navigate;
    if (callback == null) {
      throw const AgentCommandException(
        'renderer_unavailable',
        'Renderer is not bound',
      );
    }
    final before = _errorCount;
    final beforeFrame = _frameCount;
    await callback(page).timeout(const Duration(seconds: 5));
    if (_frameCount <= beforeFrame ||
        _errorCount != before ||
        _currentPage?.call() != page) {
      throw const AgentCommandException(
        'render_failed',
        'Page did not render cleanly',
      );
    }
    return {
      'view': _currentPage?.call(),
      'currentPage': _currentPage?.call(),
      'renderer': summary,
    };
  }
}

/// Private loopback control of the running application. No user content leaves it.
class AgentControl {
  AgentControl({
    required this.model,
    required this.renderer,
    required this.dataRoot,
    Future<bool> Function(String)? protectDirectory,
    Future<void> Function()? completeExit,
  }) : _protectDirectory = protectDirectory ?? _nativeProtection,
       _completeExit = completeExit ?? _nativeExit;

  final AppController model;
  final AgentRenderer renderer;
  final Directory dataRoot;
  final Future<bool> Function(String) _protectDirectory;
  final Future<void> Function() _completeExit;
  final String instanceId = const Uuid().v4();
  final String _token = base64UrlEncode(
    List<int>.generate(32, (_) => Random.secure().nextInt(256)),
  ).replaceAll('=', '');
  HttpServer? _server;
  File? _discovery;
  int _active = 0;
  bool _shuttingDown = false;
  static const _lifecycle = MethodChannel('sumoer/lifecycle');
  static const maxRequestBytes = 16 * 1024;

  static Future<bool> _nativeProtection(String path) async {
    if (!Platform.isWindows) return false;
    return await _lifecycle.invokeMethod<bool>('protectAgentDirectory', {
          'path': path,
        }) ==
        true;
  }

  static Future<void> _nativeExit() => _lifecycle.invokeMethod('completeExit');

  /// Reject links in every existing ancestor, including the discovery file.
  static Future<void> _checkPath(String path) async {
    var current = File(path).absolute.path;
    while (true) {
      final type = await FileSystemEntity.type(current, followLinks: false);
      if (type == FileSystemEntityType.link) {
        throw const AgentCommandException(
          'unsafe_path',
          'Discovery path is not private',
        );
      }
      if (type == FileSystemEntityType.directory) {
        final resolved = await Directory(current).resolveSymbolicLinks();
        if (resolved.replaceAll('\\', '/').toLowerCase() !=
            current.replaceAll('\\', '/').toLowerCase()) {
          throw const AgentCommandException(
            'unsafe_path',
            'Discovery path is not reliable',
          );
        }
      }
      final parent = File(current).parent.path;
      if (parent == current) break;
      current = parent;
    }
  }

  Future<bool> start() async {
    if (_server != null) return true;
    HttpServer? bound;
    File? temporary;
    try {
      final directory = Directory('${dataRoot.absolute.path}/agent');
      await _checkPath(directory.path);
      await directory.create(recursive: true);
      if (!await _protectDirectory(directory.path)
          .timeout(const Duration(seconds: 5))) {
        return false;
      }
      await _checkPath(directory.path);
      final file = File('${directory.path}/instance.json');
      await _checkPath(file.path);
      final type = await FileSystemEntity.type(file.path, followLinks: false);
      if (type != FileSystemEntityType.notFound &&
          type != FileSystemEntityType.file) {
        return false;
      }
      bound = await HttpServer.bind(
        InternetAddress.loopbackIPv4,
        0,
        shared: false,
      );
      bound.idleTimeout = const Duration(seconds: 5);
      temporary = File('${directory.path}/.$instanceId.tmp');
      await _checkPath(temporary.path);
      await temporary.writeAsString(
        jsonEncode({
          'format': 1,
          'pid': pid,
          'instanceId': instanceId,
          'executable': Platform.resolvedExecutable,
          'version': productVersion,
          'port': bound.port,
          'token': _token,
        }),
        flush: true,
      );
      await _checkPath(file.path);
      await temporary.rename(file.path);
      _discovery = file;
      _server = bound;
      bound.listen(
        _accept,
        onError: (Object error) {
          renderer.recordError();
        },
      );
      return true;
    } catch (_) {
      await bound?.close(force: true);
      try {
        await temporary?.delete();
      } catch (_) {}
      return false;
    }
  }

  void _accept(HttpRequest request) {
    if (_active >= 4) {
      unawaited(_error(request, 'busy', 'Too many active requests', 429));
      return;
    }
    _active++;
    unawaited(
      _handle(request).whenComplete(() {
        _active--;
      }),
    );
  }

  bool _sameSecret(String? supplied) {
    if (supplied == null) return false;
    final expected = 'Bearer $_token';
    var difference = supplied.length ^ expected.length;
    for (var i = 0; i < expected.length; i++) {
      difference |=
          expected.codeUnitAt(i) ^
          (i < supplied.length ? supplied.codeUnitAt(i) : 0);
    }
    return difference == 0;
  }

  Future<void> _handle(HttpRequest request) async {
    try {
      if (request.headers.value(HttpHeaders.hostHeader) !=
              '127.0.0.1:${_server?.port}' ||
          request.headers['origin'] != null) {
        throw const AgentCommandException(
          'forbidden',
          'Cross-site requests are forbidden',
        );
      }
      if (!_sameSecret(
        request.headers.value(HttpHeaders.authorizationHeader),
      )) {
        await _error(request, 'unauthorized', 'Authentication required', 401);
        return;
      }
      if (request.method != 'POST' ||
          request.uri.path != '/v1/command' ||
          request.uri.hasQuery) {
        await _error(request, 'not_found', 'Unsupported endpoint', 404);
        return;
      }
      if (_shuttingDown) {
        throw const AgentCommandException(
          'busy',
          'Application is shutting down',
        );
      }
      if (request.contentLength > maxRequestBytes) {
        await _error(
          request,
          'request_too_large',
          'Request exceeds limit',
          413,
        );
        return;
      }
      final bytes = <int>[];
      final chunks = StreamIterator<List<int>>(request);
      final deadline = Stopwatch()..start();
      try {
        while (true) {
          final remaining = const Duration(seconds: 3) - deadline.elapsed;
          if (remaining <= Duration.zero) {
            throw TimeoutException('body deadline');
          }
          if (!await chunks.moveNext().timeout(remaining)) break;
          if (bytes.length + chunks.current.length > maxRequestBytes) {
            await _error(
              request,
              'request_too_large',
              'Request exceeds limit',
              413,
            );
            return;
          }
          bytes.addAll(chunks.current);
        }
      } finally {
        await chunks.cancel();
      }
      final dynamic decoded;
      try {
        decoded = jsonDecode(utf8.decode(bytes));
      } catch (_) {
        throw const AgentCommandException(
          'invalid_request',
          'Expected JSON object',
        );
      }
      if (decoded is! Map<String, dynamic> ||
          decoded['command'] is! String ||
          decoded['instanceId'] != instanceId) {
        throw const AgentCommandException(
          'invalid_request',
          'Command or instance is invalid',
        );
      }
      final command = decoded['command'] as String;
      final allowed = {
        'command',
        'instanceId',
        if (command == 'ui.navigate') 'page',
      };
      if (decoded.keys.any((key) => !allowed.contains(key))) {
        throw const AgentCommandException(
          'invalid_request',
          'Unsupported argument',
        );
      }
      Map<String, dynamic> result;
      switch (command) {
        case 'status':
          result = await _status();
        case 'diagnose':
          var completed = true;
          try {
            await model.startupFinished.timeout(const Duration(seconds: 30));
          } on TimeoutException {
            completed = false;
          }
          if (completed) await renderer.renderCurrent();
          result = {
            ...await _status(),
            'diagnostic': {'startupCompleted': completed},
          };
        case 'ui.navigate':
          if (!model.connected) {
            throw const AgentCommandException(
              'not_connected',
              'Application is not connected',
            );
          }
          final page = decoded['page'];
          if (page is! String) {
            throw const AgentCommandException(
              'invalid_page',
              'Expected page name',
            );
          }
          result = await renderer.navigate(page);
          result['renderer'] = (await _status())['renderer'];
        case 'shutdown':
          if (model.calling || model.sending) {
            throw const AgentCommandException(
              'busy',
              'Call or message is active',
            );
          }
          _shuttingDown = true;
          await _reply(request, {'accepted': true});
          // The successful response must be flushed before the process exits.
          unawaited(_shutdown());
          return;
        default:
          throw const AgentCommandException(
            'unknown_command',
            'Unsupported command',
          );
      }
      await _reply(request, result);
    } on AgentCommandException catch (error) {
      await _error(
        request,
        error.code,
        error.message,
        error.code == 'forbidden' ? 403 : 400,
      );
    } on TimeoutException {
      await _error(request, 'timeout', 'Operation timed out', 408);
    } catch (_) {
      await _error(
        request,
        'internal_error',
        'Command could not be completed',
        500,
      );
    }
  }

  Future<Map<String, dynamic>> _status() async {
    Map<String, dynamic> native = {'available': false};
    try {
      final state = await _lifecycle
          .invokeMapMethod<String, dynamic>('agentWindowState')
          .timeout(const Duration(seconds: 1));
      if (state != null) {
        native = {
          'available': true,
          'firstFrame': state['firstFrame'] is bool
              ? state['firstFrame']
              : state['firstFrame'] is int
              ? state['firstFrame'] > 0
              : false,
          'visible': state['visible'] is bool ? state['visible'] : null,
          'pid': state['pid'] is int ? state['pid'] : null,
        };
      }
    } catch (_) {
      /* Unsupported native state must remain explicitly unknown. */
    }
    return {
      ...model.agentSummary,
      'executable': Platform.resolvedExecutable,
      'renderer': {...renderer.summary, 'native': native},
    };
  }

  Future<void> _shutdown() async {
    try {
      await model.shutdown().timeout(const Duration(seconds: 10));
      await close();
      await _completeExit().timeout(const Duration(seconds: 5));
    } catch (_) {
      _shuttingDown = false;
      renderer.recordError();
    }
  }

  Future<void> _reply(HttpRequest request, Map<String, dynamic> result) =>
      _write(request, {
        'ok': true,
        'instanceId': instanceId,
        'version': productVersion,
        'pid': pid,
        'result': result,
      }, 200);

  Future<void> _error(
    HttpRequest request,
    String code,
    String message,
    int status,
  ) => _write(request, {
    'ok': false,
    'error': {'code': code, 'message': message},
  }, status);

  Future<void> _write(
    HttpRequest request,
    Map<String, dynamic> value,
    int status,
  ) async {
    try {
      request.response.statusCode = status;
      request.response.headers.contentType = ContentType.json;
      request.response.headers.set(HttpHeaders.cacheControlHeader, 'no-store');
      request.response.write(jsonEncode(value));
      await request.response.close().timeout(const Duration(seconds: 3));
    } catch (_) {
      /* A disconnected caller cannot affect the application. */
    }
  }

  Future<void> close() async {
    final server = _server;
    _server = null;
    await server?.close(force: true);
    try {
      final file = _discovery;
      if (file == null) return;
      await _checkPath(file.path);
      if (await file.length() > maxRequestBytes) return;
      final data = jsonDecode(await file.readAsString());
      if (data is Map && data['instanceId'] == instanceId) await file.delete();
    } catch (_) {
      /* Never delete another instance's discovery file. */
    }
  }
}
