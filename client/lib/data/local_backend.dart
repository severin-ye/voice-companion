import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'sumoer_api.dart';
import '../product_version.dart';
import 'memory_backup.dart';

/// Only owns a process it started. An existing desktop service is verified and
/// attached, and must never be killed by the Flutter window.
class LocalBackend {
  static Future<Map<String, dynamic>> readMemoryView(
    String userDataRoot,
    MemoryBackupGeneration generation,
  ) async {
    final root =
        Platform.environment['SUMOER_FLUTTER_BACKEND_ROOT'] ??
        '${File(Platform.resolvedExecutable).parent.path}/backend';
    final node = await File('$root/node.exe').exists()
        ? '$root/node.exe'
        : 'node';
    final result = await Process.run(node, [
      '$root/scripts/read-memory-backup.cjs',
      '--user-data-root=$userDataRoot',
      '--generation=${generation.directory.absolute.path}',
    ], workingDirectory: root).timeout(const Duration(seconds: 30));
    if (result.exitCode != 0 || '${result.stdout}'.length > 32 * 1024 * 1024) {
      throw StateError('本地记忆副本读取失败');
    }
    return Map<String, dynamic>.from(jsonDecode('${result.stdout}') as Map);
  }

  static bool isRecoveredProfile(String userDataRoot, String profile) {
    final normalized = profile.replaceAll('\\', '/').toLowerCase();
    final parent =
        '${userDataRoot.replaceAll('\\', '/').toLowerCase()}/recovered-stores/';
    return normalized.startsWith(parent) &&
        RegExp(
          r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
        ).hasMatch(normalized.substring(parent.length));
  }

  static Future<String> restoreMemoryProfile(
    String userDataRoot,
    MemoryBackupGeneration generation,
  ) async {
    final root =
        Platform.environment['SUMOER_FLUTTER_BACKEND_ROOT'] ??
        '${File(Platform.resolvedExecutable).parent.path}/backend';
    final node = await File('$root/node.exe').exists()
        ? '$root/node.exe'
        : 'node';
    final result = await Process.run(node, [
      '$root/scripts/restore-memory-backup.cjs',
      '--user-data-root=$userDataRoot',
      '--generation=${generation.directory.absolute.path}',
      '--store-id=${generation.manifest['storeId']}',
      '--data-identity=${generation.manifest['dataIdentity']}',
    ], workingDirectory: root).timeout(const Duration(minutes: 2));
    if (result.exitCode != 0 || '${result.stdout}'.length > 4096) {
      throw StateError('本地副本恢复失败');
    }
    final value = jsonDecode('${result.stdout}') as Map;
    final profile = '${value['userDataRoot']}';
    if (!isRecoveredProfile(userDataRoot, profile)) throw StateError('恢复目录不符');
    return profile;
  }

  /// Explicit directories are for controlled test copies; default never uses AppData.
  static String resolveUserDataDirectory(
    List<String> args,
    Map<String, String> environment,
  ) {
    final override = args
        .where((value) => value.startsWith('--sumoer-user-data-dir='))
        .firstOrNull;
    final value = override == null
        ? environment['USERPROFILE']
        : override.substring('--sumoer-user-data-dir='.length);
    // Windows drive-absolute or UNC; reject drive-relative and root-relative paths.
    if (value == null ||
        value.trim().isEmpty ||
        !(RegExp(r'^[a-zA-Z]:[\\/]').hasMatch(value) ||
            RegExp(r'^[\\]{2}[^\\/]+[\\/][^\\/]+').hasMatch(value))) {
      throw StateError('无法确认绝对用户目录，已停止启动以保护原有内容');
    }
    return override == null ? '$value/.sumoer-companion' : value;
  }

  Process? _process;
  Future<Map<String, dynamic>?>? _starting;
  int _generation = 0;
  final _listeners = <StreamSubscription<String>>[];
  Future<Map<String, dynamic>?> start(List<String> args) =>
      _starting ??= _start(args).whenComplete(() => _starting = null);

  Future<Map<String, dynamic>?> _start(List<String> args) async {
    final generation = _generation;
    if (!Platform.isWindows) return null;
    final userData = resolveUserDataDirectory(args, Platform.environment);
    final markerFile = File('$userData/data/.store-identity.json');
    Map<String, dynamic> marker;
    try {
      marker = Map<String, dynamic>.from(
        jsonDecode(await markerFile.readAsString()) as Map,
      );
      if (marker['schemaVersion'] != 1 ||
          !RegExp(r'^[0-9a-fA-F]{16}$').hasMatch('${marker['dataIdentity']}') ||
          !RegExp(
            r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
          ).hasMatch('${marker['storeId']}')) {
        throw const FormatException('Invalid migration marker');
      }
    } catch (_) {
      throw StateError('正式数据尚未迁移就绪，已停止启动以保护原有内容');
    }
    final expectedIdentity = marker['dataIdentity'];
    final expectedDataRoot = Directory('$userData/data').absolute.path
        .replaceAll('\\', '/')
        .toLowerCase();
    final recordFile = File('$userData/runtime.json');
    bool incompatibleInstance = false;
    if (await recordFile.exists()) {
      try {
        final record = Map<String, dynamic>.from(
          jsonDecode(await recordFile.readAsString()) as Map,
        );
        final uri = Uri.parse('${record['serviceUrl']}');
        if (uri.scheme == 'http' &&
            ['127.0.0.1', 'localhost', '::1'].contains(uri.host) &&
            uri.userInfo.isEmpty &&
            !uri.hasQuery &&
            !uri.hasFragment &&
            uri.path.isEmpty) {
          final api = SumoerApi(
            origin: uri,
            token: '${record['accessToken']}',
            allowLoopbackHttp: true,
          );
          try {
            final health = await api.connection().timeout(
              const Duration(seconds: 2),
            );
            if (record['dataIdentity'] == expectedIdentity &&
                record['storeId'] == marker['storeId'] &&
                '${record['dataRoot']}'.replaceAll('\\', '/').toLowerCase() ==
                    expectedDataRoot &&
                health['instanceToken'] == record['instanceToken'] &&
                (health['instance'] as Map?)?['dataIdentity'] ==
                    record['dataIdentity'] &&
                (health['instance'] as Map?)?['storeId'] == marker['storeId'] &&
                '${(health['instance'] as Map?)?['dataRoot']}'
                        .replaceAll('\\', '/')
                        .toLowerCase() ==
                    expectedDataRoot) {
              if (health['appVersion'] == productVersion &&
                  generation == _generation) {
                return record;
              }
              incompatibleInstance = true;
            }
          } finally {
            api.close();
          }
        }
      } catch (_) {
        /* A stale record is not a live instance. */
      }
    }
    if (generation != _generation) throw StateError('本机服务启动已取消');
    if (incompatibleInstance) {
      throw StateError('旧版语音陪伴助手服务仍在运行，请先退出旧版，再重新打开当前版本');
    }
    final configured = Platform.environment['SUMOER_FLUTTER_BACKEND_ROOT'];
    final root =
        configured ??
        '${File(Platform.resolvedExecutable).parent.path}/backend';
    if (!await File('$root/scripts/flutter-backend.cjs').exists()) return null;
    final node = await File('$root/node.exe').exists()
        ? '$root/node.exe'
        : 'node';
    final ready = Completer<Map<String, dynamic>>();
    String? startupFailure;
    final stderrDone = Completer<void>();
    final process = await Process.start(
      node,
      [
        '$root/scripts/flutter-backend.cjs',
        '--sumoer-user-data-dir=$userData',
        '--sumoer-port=0',
      ],
      workingDirectory: root,
      mode: ProcessStartMode.normal,
    );
    if (generation != _generation) {
      await process.stdin.close();
      try {
        await process.exitCode.timeout(const Duration(seconds: 5));
      } catch (_) {
        process.kill();
      }
      throw StateError('本机服务启动已取消');
    }
    _process = process;
    _listeners.add(
      process.stdout
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .listen((line) {
            if (line.startsWith('SUMOER_READY ') && !ready.isCompleted) {
              ready.complete(
                Map<String, dynamic>.from(
                  jsonDecode(line.substring(13)) as Map,
                ),
              );
            }
          }),
    );
    // Drain logs without copying private backend output into the UI or tokens
    // into public build receipts. Startup errors have a single safe message.
    _listeners.add(
      process.stderr
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .listen(
            (line) {
              if (line.startsWith('SUMOER_STARTUP_ERROR ')) {
                try {
                  final value = jsonDecode(
                    line.substring('SUMOER_STARTUP_ERROR '.length),
                  );
                  if (value is Map && value['message'] is String) {
                    startupFailure = value['message'] as String;
                  }
                } catch (_) {
                  /* Unrecognized stderr is never displayed. */
                }
              }
            },
            onDone: () {
              if (!stderrDone.isCompleted) stderrDone.complete();
            },
          ),
    );
    unawaited(
      process.exitCode.then((code) async {
        try {
          await stderrDone.future.timeout(const Duration(seconds: 1));
        } catch (_) {}
        if (!ready.isCompleted) {
          ready.completeError(
            StateError(startupFailure ?? '本机服务启动失败，请查看启动诊断并重试'),
          );
        }
      }),
    );
    try {
      return await ready.future.timeout(const Duration(seconds: 30));
    } catch (_) {
      await close();
      rethrow;
    }
  }

  Future<void> close() async {
    _generation++;
    final process = _process;
    _process = null;
    if (process != null) {
      try {
        process.stdin.writeln('stop');
        await process.stdin.close();
        await process.exitCode.timeout(const Duration(seconds: 5));
      } catch (_) {
        process.kill();
      }
    }
    for (final listener in _listeners) {
      await listener.cancel();
    }
    _listeners.clear();
  }
}
