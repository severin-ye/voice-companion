import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/data/memory_backup.dart';
import 'package:sumoer/data/sumoer_api.dart';

const store = '11111111-1111-4111-8111-111111111111';
const identity = 'aaaaaaaaaaaaaaaa';

class FakeTransport implements MemoryBackupTransport {
  int revision = 1;
  int downloads = 0;
  String? snapshotRevision;
  bool fail = false;
  bool badHash = false, duplicate = false, trailing = false, truncated = false;
  bool missingPersona = false, partialIndex = false, badEmbedding = false;
  String name = 'conversations.db';
  String source = identity;
  Completer<void>? gate;
  @override
  Future<Map<String, dynamic>> fetchRevision() async => {
    'schemaVersion': 1,
    'storeId': store,
    'dataIdentity': source,
    'revision': '$revision',
    'appVersion': '1.0.0',
  };
  @override
  Stream<List<int>> downloadSnapshot() async* {
    downloads++;
    await gate?.future;
    if (fail) throw const SocketException('secret token private url');
    final bytes = utf8.encode('memory-$revision');
    final manifest = utf8.encode(
      jsonEncode({
        'schemaVersion': 1,
        'storeId': store,
        'dataIdentity': source,
        'revision': snapshotRevision ?? '$revision',
        'appVersion': '1.0.0',
        'createdAt': DateTime.now().toUtc().toIso8601String(),
        'snapshotId':
            '22222222-2222-4222-8222-${revision.toString().padLeft(12, '0')}',
        'embedding': {'model': 'none', 'dimensions': badEmbedding ? 0 : 2048},
        'absentOptionalFiles': [
          'mem0-history.db',
          'mem0-vectors.db',
          'mem0-vectors_entities.db',
        ],
        'files': [
          {
            'name': name,
            'size': bytes.length,
            'sha256': badHash ? '0' * 64 : sha256.convert(bytes).toString(),
          },
          if (duplicate)
            {'name': name, 'size': 0, 'sha256': sha256.convert([]).toString()},
          if (!missingPersona)
            {
              'name': 'persona.md',
              'size': 1,
              'sha256': sha256.convert([80]).toString(),
            },
          if (partialIndex)
            {
              'name': 'mem0-history.db',
              'size': 1,
              'sha256': sha256.convert([72]).toString(),
            },
        ],
      }),
    );
    final header = ByteData(4)..setUint32(0, manifest.length);
    final zipped = gzip.encode([
      ...header.buffer.asUint8List(),
      ...manifest,
      ...bytes,
      if (!missingPersona) 80,
      if (partialIndex) 72,
      if (trailing) 99,
    ]);
    if (truncated) zipped.removeRange(zipped.length - 5, zipped.length);
    for (var i = 0; i < zipped.length; i += 7) {
      yield zipped.sublist(i, i + 7 > zipped.length ? zipped.length : i + 7);
    }
  }

  @override
  void cancel() {}
}

void main() {
  late Directory root;
  late FakeTransport transport;
  late MemoryBackupService service;
  setUp(() async {
    root = await Directory.systemTemp.createTemp('memory-backup-');
    transport = FakeTransport();
    service = MemoryBackupService(
      userDataRoot: root,
      transport: transport,
      pollInterval: const Duration(days: 1),
    );
  });
  tearDown(() async {
    service.dispose();
    await Future<void>.delayed(const Duration(milliseconds: 20));
    await root.delete(recursive: true);
  });
  Future<void> start() async {
    service.start(expectedStoreId: store, expectedDataIdentity: identity);
    await service.syncNow();
  }

  test('never labels an unrestorable missing-persona/partial-index/invalid-embedding backup complete', () async {
    await start();
    final last = service.status.revision;
    transport.revision++;
    for (final kind in ['persona', 'index', 'embedding']) {
      transport.missingPersona = kind == 'persona';
      transport.partialIndex = kind == 'index';
      transport.badEmbedding = kind == 'embedding';
      await service.syncNow();
      expect(service.status.errorCode, 'invalid_manifest');
      expect((await service.listLatest())!.manifest['revision'], last);
    }
  });

  test(
    'snapshot can advance after revision polling without starving backups',
    () async {
      transport.snapshotRevision = '2';
      await start();
      expect((await service.listLatest())!.manifest['revision'], '2');
      expect(service.status.revision, '2');
      expect(service.status.stale, false);
    },
  );

  test(
    'binary transport authenticates forbids redirects and leaves chat API open',
    () async {
      final requests = <http.Request>[];
      final bytes = gzip.encode([1, 2, 3]);
      final api = SumoerApi(
        origin: Uri.parse('https://example.test'),
        token: 'private-token',
        client: MockClient((request) async {
          requests.add(request);
          if (request.url.path.endsWith('/snapshot')) {
            return http.Response.bytes(
              bytes,
              200,
              headers: {'content-type': 'application/octet-stream'},
            );
          }
          return http.Response('{}', 200);
        }),
      );
      expect(await api.memoryBackupSnapshot().expand((v) => v).toList(), bytes);
      expect(requests.single.followRedirects, false);
      expect(requests.single.headers['X-Sumoer-Access'], 'private-token');
      expect(requests.single.headers['Accept-Encoding'], 'identity');
      api.cancelMemoryBackup();
      expect(await api.request('/api/health'), {});
      api.close();
    },
  );
  test(
    'unexpected content encoding or redirect is rejected without leaking body',
    () async {
      for (final statusCode in [200, 302]) {
        final api = SumoerApi(
          origin: Uri.parse('https://example.test'),
          token: 'private-token',
          client: MockClient(
            (request) async => http.Response(
              'private-server-body',
              statusCode,
              headers: {
                'content-type': 'application/octet-stream',
                'content-encoding': 'gzip',
              },
            ),
          ),
        );
        await expectLater(
          api.memoryBackupSnapshot().drain<void>(),
          throwsA(
            isA<SumoerApiException>().having(
              (error) => error.message,
              'message',
              isNot(contains('private')),
            ),
          ),
        );
        api.close();
      }
    },
  );
  test(
    'unsafe storage root cannot be followed or overwrite live data',
    () async {
      await File('${root.path}/server-memory-backups')
          .writeAsString('protected');
      await start();
      expect(service.status.errorCode, 'unsafe_path');
      expect(
        await File('${root.path}/server-memory-backups').readAsString(),
        'protected',
      );
      expect(transport.downloads, 0);
    },
  );

  test(
    'corrupt checksum duplicate trailing truncated gzip preserve last good',
    () async {
      await start();
      for (final fault in ['hash', 'duplicate', 'trailing', 'truncated']) {
        transport.revision++;
        transport.badHash = fault == 'hash';
        transport.duplicate = fault == 'duplicate';
        transport.trailing = fault == 'trailing';
        transport.truncated = fault == 'truncated';
        await service.syncNow();
        expect(
          (await service.listLatest())!.manifest['revision'],
          '1',
          reason: fault,
        );
        expect(service.status.stale, true);
      }
    },
  );
  test('compressed size limit cannot publish a generation', () async {
    service.dispose();
    service = MemoryBackupService(
      userDataRoot: root,
      transport: transport,
      maxCompressedBytes: 8,
    );
    await start();
    expect(await service.listLatest(), isNull);
    expect(service.status.errorCode, 'size_limit');
  });
  test('retention keeps baseline and latest three and offline cold start is network free', () async {
    await start();
    for (var revision = 2; revision <= 7; revision++) {
      transport.revision = revision;
      await service.syncNow();
    }
    final generations = await service.listGenerations();
    expect(generations.map((g) => g.manifest['revision']).toSet(), {
      '1',
      '5',
      '6',
      '7',
    });
    service.dispose();
    service = MemoryBackupService(userDataRoot: root, transport: transport);
    final downloads = transport.downloads;
    final latest = await service.loadLocalSource(
      expectedStoreId: store,
      expectedDataIdentity: identity,
    );
    expect(latest!.manifest['revision'], '7');
    expect(transport.downloads, downloads);
    expect(service.status.stale, true);
    expect(service.status.lastSuccessAt, isNotNull);
  });
  test('reconnect and identity switch fence previous transfer', () async {
    await start();
    transport.revision = 2;
    transport.gate = Completer<void>();
    final pending = service.syncNow();
    await Future<void>.delayed(const Duration(milliseconds: 20));
    service.start(
      expectedStoreId: store,
      expectedDataIdentity: 'bbbbbbbbbbbbbbbb',
    );
    transport.gate!.complete();
    await pending;
    await Future<void>.delayed(const Duration(milliseconds: 30));
    expect(await service.listLatest(), isNull);
    service.start(expectedStoreId: store, expectedDataIdentity: identity);
    await Future<void>.delayed(const Duration(milliseconds: 50));
    await service.syncNow();
    expect((await service.listLatest())!.manifest['revision'], '2');
  });

  test('persists verified snapshot and deduplicates revision', () async {
    await start();
    final latest = await service.listLatest();
    expect(latest, isNotNull);
    expect(
      await File('${latest!.directory.path}/conversations.db').readAsString(),
      'memory-1',
    );
    await service.syncNow();
    expect(transport.downloads, 1);
    expect(Directory('${root.path}/data').existsSync(), false);
  });
  test('failure preserves last complete and sanitizes status', () async {
    await start();
    transport.revision = 2;
    transport.fail = true;
    await service.syncNow();
    expect((await service.listLatest())!.manifest['revision'], '1');
    expect(service.status.stale, true);
    expect(service.status.errorCode, isNot(contains('secret')));
  });
  test(
    'restart scans receipts despite corrupt pointer and rejects corrupt file',
    () async {
      await start();
      final old = (await service.listLatest())!;
      await File('${root.path}/server-memory-backups/$store/latest.json')
          .writeAsString('broken');
      service.dispose();
      service = MemoryBackupService(
        userDataRoot: root,
        transport: transport,
        pollInterval: const Duration(days: 1),
      );
      await start();
      expect(transport.downloads, 1);
      await File('${old.directory.path}/conversations.db')
          .writeAsString('broken');
      await service.syncNow();
      expect(transport.downloads, 2);
      expect(await service.listLatest(), isNotNull);
    },
  );
  test('source mismatch and traversal cannot replace last good', () async {
    await start();
    transport.revision = 2;
    transport.source = 'bbbbbbbbbbbbbbbb';
    await service.syncNow();
    expect((await service.listLatest())!.manifest['revision'], '1');
    transport.source = identity;
    transport.name = '../data/conversations.db';
    await service.syncNow();
    expect((await service.listLatest())!.manifest['revision'], '1');
  });
  test(
    'overlapping sync coalesces and stopped download cannot publish',
    () async {
      await start();
      transport.revision = 2;
      transport.gate = Completer<void>();
      final a = service.syncNow();
      final b = service.syncNow();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      service.stop();
      transport.gate!.complete();
      await Future.wait([a, b]);
      expect((await service.listLatest())!.manifest['revision'], '1');
      expect(transport.downloads, 2);
    },
  );
}
