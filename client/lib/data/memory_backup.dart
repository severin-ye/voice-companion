import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

import 'sumoer_api.dart';

abstract interface class MemoryBackupTransport {
  Future<Map<String, dynamic>> fetchRevision();
  Stream<List<int>> downloadSnapshot();
  void cancel();
}

class ApiMemoryBackupTransport implements MemoryBackupTransport {
  ApiMemoryBackupTransport(this.api);
  final SumoerApi api;
  @override
  Future<Map<String, dynamic>> fetchRevision() =>
      api.request('/api/memory-backup/revision');
  @override
  Stream<List<int>> downloadSnapshot() => api.memoryBackupSnapshot();
  @override
  void cancel() => api.cancelMemoryBackup();
}

class MemoryBackupStatus {
  const MemoryBackupStatus({
    this.lastSuccessAt,
    this.revision,
    this.errorCode,
    this.stale = true,
    this.syncing = false,
  });
  final DateTime? lastSuccessAt;
  final String? revision, errorCode;
  final bool stale, syncing;
}

class MemoryBackupGeneration {
  const MemoryBackupGeneration(this.directory, this.manifest, this.completedAt);
  final Directory directory;
  final Map<String, dynamic> manifest;
  final DateTime completedAt;
}

/// One-way preservation only. Never opens or changes the live data directory.
/// Keeps the first baseline, latest three, and daily recovery checkpoints.
class MemoryBackupService {
  MemoryBackupService({
    required this.userDataRoot,
    required this.transport,
    this.onStatus,
    this.pollInterval = const Duration(seconds: 5),
    this.maxCompressedBytes = 256 * 1024 * 1024,
    this.maxUncompressedBytes = 1024 * 1024 * 1024,
  });
  final Directory userDataRoot;
  final MemoryBackupTransport transport;
  final void Function(MemoryBackupStatus)? onStatus;
  final Duration pollInterval;
  final int maxCompressedBytes, maxUncompressedBytes;
  MemoryBackupStatus status = const MemoryBackupStatus();
  String? _store, _identity;
  String? _latestSnapshotId;
  bool _running = false, _disposed = false;
  int _epoch = 0, _failures = 0;
  Timer? _timer;
  Future<void>? _flight;
  static final _uuid = RegExp(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
  );
  static final _identityPattern = RegExp(r'^[0-9a-f]{16}$');
  static const _names = {
    'conversations.db',
    'mem0-vectors.db',
    'mem0-vectors_entities.db',
    'mem0-history.db',
    'persona.md',
  };

  void start({
    required String expectedStoreId,
    required String expectedDataIdentity,
  }) {
    if (_disposed) throw StateError('Backup service disposed');
    if (!_uuid.hasMatch(expectedStoreId) ||
        !_identityPattern.hasMatch(expectedDataIdentity)) {
      throw ArgumentError('Invalid backup source identity');
    }
    if (_running &&
        _store == expectedStoreId &&
        _identity == expectedDataIdentity) {
      return;
    }
    stop();
    _latestSnapshotId = null;
    _store = expectedStoreId;
    _identity = expectedDataIdentity;
    _running = true;
    _failures = 0;
    status = const MemoryBackupStatus();
    // A new identity waits for the cancelled generation to relinquish its slot.
    final prior = _flight;
    if (prior == null) {
      unawaited(syncNow());
    } else {
      unawaited(
        prior.then((_) {
          if (_running) return syncNow();
        }),
      );
    }
  }

  void stop() {
    _running = false;
    _epoch++;
    _timer?.cancel();
    _timer = null;
    transport.cancel();
    _emit(
      MemoryBackupStatus(
        lastSuccessAt: status.lastSuccessAt,
        revision: status.revision,
        stale: true,
      ),
    );
  }

  void dispose() {
    stop();
    _disposed = true;
  }

  /// Binds a persisted source while offline, with no requests or polling.
  Future<MemoryBackupGeneration?> loadLocalSource({
    required String expectedStoreId,
    required String expectedDataIdentity,
  }) async {
    if (_disposed || _running || _flight != null) {
      throw StateError('Backup service is active');
    }
    if (!_uuid.hasMatch(expectedStoreId) ||
        !_identityPattern.hasMatch(expectedDataIdentity)) {
      throw ArgumentError('Invalid backup source identity');
    }
    _store = expectedStoreId;
    _identity = expectedDataIdentity;
    _latestSnapshotId = null;
    try {
      final latest = await listLatest();
      _emit(
        MemoryBackupStatus(
          lastSuccessAt: latest?.completedAt,
          revision: latest?.manifest['revision'],
          stale: true,
        ),
      );
      return latest;
    } catch (_) {
      _emit(const MemoryBackupStatus(errorCode: 'backup_unavailable'));
      return null;
    }
  }

  void _check(int epoch) {
    if (!_running || epoch != _epoch) throw const _BackupFailure('cancelled');
  }

  void _emit(MemoryBackupStatus next) {
    status = next;
    try {
      onStatus?.call(next);
    } catch (_) {
      /* observers cannot break preservation */
    }
  }

  Future<void> syncNow() {
    if (_flight != null) return _flight!;
    if (!_running || _disposed) return Future.value();
    _timer?.cancel();
    final epoch = _epoch;
    final future = _sync(epoch);
    _flight = future;
    return future.whenComplete(() {
      _flight = null;
      if (_running && epoch == _epoch) {
        final delay = _failures == 0
            ? pollInterval
            : Duration(seconds: min(60, 5 * (1 << min(_failures - 1, 4))));
        _timer = Timer(delay, () => unawaited(syncNow()));
      }
    });
  }

  Future<void> _safeDirectory(Directory directory) async {
    final chain = <Directory>[];
    var current = directory.absolute;
    while (current.parent.path != current.path) {
      chain.add(current);
      current = current.parent;
    }
    for (final item in chain.reversed) {
      final type = await FileSystemEntity.type(item.path, followLinks: false);
      if (type == FileSystemEntityType.notFound) {
        await item.create();
      } else if (type != FileSystemEntityType.directory) {
        throw const _BackupFailure('unsafe_path');
      }
    }
  }

  Directory get _sourceRoot =>
      Directory('${userDataRoot.path}/server-memory-backups/$_store');
  void _validate(Map<String, dynamic> value, {bool snapshot = false}) {
    if (value['schemaVersion'] != 1 ||
        value['storeId'] != _store ||
        value['dataIdentity'] != _identity ||
        value['revision'] is! String ||
        (value['revision'] as String).isEmpty ||
        (value['revision'] as String).length > 256 ||
        value['appVersion'] is! String) {
      throw const _BackupFailure('source_mismatch');
    }
    if (!snapshot) return;
    final embedding = value['embedding'];
    if (value['snapshotId'] is! String ||
        !_uuid.hasMatch(value['snapshotId']) ||
        value['createdAt'] is! String ||
        DateTime.tryParse(value['createdAt']) == null ||
        embedding is! Map ||
        embedding['model'] is! String ||
        (embedding['model'] as String).length > 256 ||
        RegExp(r'[\r\n\x00]').hasMatch(embedding['model']) ||
        embedding['dimensions'] is! int ||
        embedding['dimensions'] < 1 ||
        embedding['dimensions'] > 65536 ||
        value['files'] is! List) {
      throw const _BackupFailure('invalid_manifest');
    }
    final names = <String>{};
    var total = 0;
    for (final item in value['files']) {
      if (item is! Map ||
          !_names.contains(item['name']) ||
          !names.add(item['name'] as String) ||
          item['size'] is! int ||
          item['size'] <= 0 ||
          item['sha256'] is! String ||
          !RegExp(r'^[0-9a-f]{64}$').hasMatch(item['sha256'])) {
        throw const _BackupFailure('invalid_manifest');
      }
      total += item['size'] as int;
    }
    const backend = {
      'mem0-history.db',
      'mem0-vectors.db',
      'mem0-vectors_entities.db',
    };
    final present = names.intersection(backend);
    final absent = value['absentOptionalFiles'];
    final declaredAbsent =
        absent is List &&
        absent.length == 3 &&
        absent.toSet().containsAll(backend);
    if (!names.contains('conversations.db') ||
        !names.contains('persona.md') ||
        (present.isNotEmpty && present.length != 3) ||
        (present.isEmpty && !declaredAbsent) ||
        total > maxUncompressedBytes) {
      throw const _BackupFailure('invalid_manifest');
    }
  }

  Future<void> _sync(int epoch) async {
    Directory? staging;
    String? streamFailure;
    try {
      final latest = await listLatest();
      _check(epoch);
      _emit(
        MemoryBackupStatus(
          lastSuccessAt: latest?.completedAt,
          revision: latest?.manifest['revision'],
          stale: true,
          syncing: true,
        ),
      );
      final remote = await transport.fetchRevision();
      _check(epoch);
      _validate(remote);
      if (latest?.manifest['revision'] == remote['revision']) {
        _failures = 0;
        _emit(
          MemoryBackupStatus(
            lastSuccessAt: latest!.completedAt,
            revision: remote['revision'],
            stale: false,
          ),
        );
        return;
      }
      await _safeDirectory(_sourceRoot);
      staging = await Directory(
        '${_sourceRoot.path}/.incoming-${DateTime.now().microsecondsSinceEpoch}',
      ).create();
      final archive = File('${staging.path}/payload');
      var compressed = 0, uncompressed = 0;
      final stream = transport
          .downloadSnapshot()
          .map((chunk) {
            _check(epoch);
            compressed += chunk.length;
            if (compressed > maxCompressedBytes) {
              streamFailure = 'size_limit';
              throw const _BackupFailure('size_limit');
            }
            return chunk;
          })
          .transform(gzip.decoder)
          .map((chunk) {
            _check(epoch);
            uncompressed += chunk.length;
            if (uncompressed > maxUncompressedBytes + 1024 * 1024 + 4) {
              streamFailure = 'size_limit';
              throw const _BackupFailure('size_limit');
            }
            return chunk;
          })
          .timeout(const Duration(seconds: 30));
      final sink = archive.openWrite();
      try {
        await sink.addStream(stream);
      } finally {
        await sink.close();
      }
      _check(epoch);
      final reader = await archive.open();
      late Map<String, dynamic> manifest;
      late List<int> manifestBytes;
      try {
        final header = await reader.read(4);
        if (header.length != 4) throw const _BackupFailure('invalid_archive');
        final length = ByteData.sublistView(header).getUint32(0);
        if (length == 0 || length > 1024 * 1024) {
          throw const _BackupFailure('invalid_manifest');
        }
        manifestBytes = await reader.read(length);
        if (manifestBytes.length != length) {
          throw const _BackupFailure('invalid_archive');
        }
        manifest = Map<String, dynamic>.from(
          jsonDecode(utf8.decode(manifestBytes)) as Map,
        );
        _validate(manifest, snapshot: true);
        // The server can advance between revision polling and snapshot capture.
        // The authenticated, source-bound manifest is the captured revision.
        for (final entry in manifest['files']) {
          final output = File('${staging.path}/${entry['name']}').openWrite();
          var remaining = entry['size'] as int;
          try {
            while (remaining > 0) {
              _check(epoch);
              final part = await reader.read(min(65536, remaining));
              if (part.isEmpty) throw const _BackupFailure('invalid_archive');
              output.add(part);
              remaining -= part.length;
            }
            await output.flush();
          } finally {
            await output.close();
          }
          if ((await sha256
                      .bind(File('${staging.path}/${entry['name']}').openRead())
                      .first)
                  .toString() !=
              entry['sha256']) {
            throw const _BackupFailure('checksum_mismatch');
          }
        }
        if ((await reader.read(1)).isNotEmpty) {
          throw const _BackupFailure('invalid_archive');
        }
      } finally {
        await reader.close();
      }
      await archive.delete();
      _check(epoch);
      await File('${staging.path}/manifest.json')
          .writeAsBytes(manifestBytes, flush: true);
      final completed = DateTime.now().toUtc();
      await File('${staging.path}/receipt.json').writeAsString(
        jsonEncode({
          'manifestSha256': sha256.convert(manifestBytes).toString(),
          'completedAt': completed.toIso8601String(),
        }),
        flush: true,
      );
      final generations = Directory('${_sourceRoot.path}/generations');
      await _safeDirectory(generations);
      _check(epoch);
      final destination = Directory(
        '${generations.path}/${manifest['snapshotId']}',
      );
      if (await FileSystemEntity.type(destination.path, followLinks: false) !=
          FileSystemEntityType.notFound) {
        // A previously corrupted generation is retained for diagnosis, never reused.
        await destination.rename(
          '${_sourceRoot.path}/.quarantine-${DateTime.now().microsecondsSinceEpoch}',
        );
      }
      _check(epoch);
      await staging.rename(destination.path);
      staging = null;
      // Unique pointer files avoid Windows replace-existing rename semantics.
      // Recovery always scans verified receipts, so a pointer crash loses nothing.
      final pointer = File(
        '${_sourceRoot.path}/latest-${DateTime.now().microsecondsSinceEpoch}.tmp',
      );
      await pointer.writeAsString(
        jsonEncode({'snapshotId': manifest['snapshotId']}),
        flush: true,
      );
      final oldPointer = File('${_sourceRoot.path}/latest.json');
      if (await FileSystemEntity.type(oldPointer.path, followLinks: false) ==
          FileSystemEntityType.file) {
        await oldPointer.delete();
      }
      await pointer.rename(oldPointer.path);
      _check(epoch);
      _latestSnapshotId = manifest['snapshotId'];
      await _prune(epoch);
      _check(epoch);
      _failures = 0;
      _emit(
        MemoryBackupStatus(
          lastSuccessAt: completed,
          revision: manifest['revision'],
          stale: false,
        ),
      );
    } catch (error) {
      if (epoch == _epoch && _running) {
        _failures++;
        _emit(
          MemoryBackupStatus(
            lastSuccessAt: status.lastSuccessAt,
            revision: status.revision,
            stale: true,
            errorCode:
                streamFailure ??
                (error is _BackupFailure ? error.code : 'backup_unavailable'),
          ),
        );
      }
    } finally {
      if (staging != null) {
        try {
          await staging.delete(recursive: true);
        } catch (_) {}
      }
    }
  }

  Future<MemoryBackupGeneration?> listLatest() async {
    if (_latestSnapshotId != null) {
      final cached = await listGenerations(onlySnapshotId: _latestSnapshotId);
      if (cached.isNotEmpty) return cached.first;
    }
    final all = await listGenerations();
    _latestSnapshotId = all.isEmpty ? null : all.first.manifest['snapshotId'];
    return all.isEmpty ? null : all.first;
  }

  Future<void> _prune(int epoch) async {
    final all = await listGenerations();
    _check(epoch);
    if (all.length <= 3) return;
    final keep = all.take(3).map((item) => item.directory.path).toSet()
      ..add(all.last.directory.path);
    final byDay = <String, MemoryBackupGeneration>{};
    for (final item in all.reversed) {
      final day = item.completedAt.toUtc().toIso8601String().substring(0, 10);
      byDay.putIfAbsent(day, () => item);
    }
    final days = byDay.keys.toList()..sort((a, b) => b.compareTo(a));
    for (final day in days.take(7)) {
      keep.add(byDay[day]!.directory.path);
    }
    for (final item in all) {
      if (keep.contains(item.directory.path)) continue;
      _check(epoch);
      final expected = <String>{
        'manifest.json',
        'receipt.json',
        for (final entry in item.manifest['files']) entry['name'] as String,
      };
      final children = await item.directory.list(followLinks: false).toList();
      if (children.length != expected.length ||
          children.any(
            (child) =>
                child is! File ||
                !expected.contains(child.uri.pathSegments.last),
          )) {
        continue;
      }
      for (final child in children) {
        _check(epoch);
        if (await FileSystemEntity.type(child.path, followLinks: false) !=
            FileSystemEntityType.file) {
          throw const _BackupFailure('unsafe_path');
        }
      }
      for (final child in children) {
        _check(epoch);
        await child.delete();
      }
      await item.directory.delete();
    }
  }

  Future<List<MemoryBackupGeneration>> listGenerations({
    String? onlySnapshotId,
  }) async {
    if (_store == null) return [];
    final root = Directory('${_sourceRoot.path}/generations');
    // No directory creation or link following on read/recovery.
    for (
      var item = root.absolute;
      item.parent.path != item.path;
      item = item.parent
    ) {
      final type = await FileSystemEntity.type(item.path, followLinks: false);
      if (type == FileSystemEntityType.notFound) return [];
      if (type != FileSystemEntityType.directory) {
        throw const _BackupFailure('unsafe_path');
      }
    }
    final result = <MemoryBackupGeneration>[];
    await for (final entity in root.list(followLinks: false)) {
      try {
        final basename = entity.uri.pathSegments
            .where((v) => v.isNotEmpty)
            .last;
        if (onlySnapshotId != null && basename != onlySnapshotId) continue;
        if (!_uuid.hasMatch(basename) || entity is! Directory) continue;
        final manifestFile = File('${entity.path}/manifest.json');
        final receiptFile = File('${entity.path}/receipt.json');
        if (await FileSystemEntity.type(
                  manifestFile.path,
                  followLinks: false,
                ) !=
                FileSystemEntityType.file ||
            await FileSystemEntity.type(receiptFile.path, followLinks: false) !=
                FileSystemEntityType.file ||
            await manifestFile.length() > 1024 * 1024 ||
            await receiptFile.length() > 4096) {
          continue;
        }
        final bytes = await manifestFile.readAsBytes();
        final receipt = jsonDecode(await receiptFile.readAsString()) as Map;
        if (receipt['manifestSha256'] != sha256.convert(bytes).toString()) {
          continue;
        }
        final manifest = Map<String, dynamic>.from(
          jsonDecode(utf8.decode(bytes)) as Map,
        );
        _validate(manifest, snapshot: true);
        if (manifest['snapshotId'] != basename) continue;
        var valid = true;
        for (final entry in manifest['files']) {
          final file = File('${entity.path}/${entry['name']}');
          if (await FileSystemEntity.type(file.path, followLinks: false) !=
                  FileSystemEntityType.file ||
              await file.length() != entry['size'] ||
              (await sha256.bind(file.openRead()).first).toString() !=
                  entry['sha256']) {
            valid = false;
            break;
          }
        }
        if (valid) {
          result.add(
            MemoryBackupGeneration(
              entity,
              manifest,
              DateTime.parse(receipt['completedAt']),
            ),
          );
        }
      } catch (_) {
        /* incomplete or corrupt receipts are not recoverable */
      }
    }
    result.sort((a, b) => b.completedAt.compareTo(a.completedAt));
    return result;
  }
}

class _BackupFailure implements Exception {
  const _BackupFailure(this.code);
  final String code;
}
