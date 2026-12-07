import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/data/memory_backup.dart';
import 'package:sumoer/data/local_backend.dart';
import 'package:sumoer/data/memory_sync.dart';
import 'package:sumoer/data/sumoer_api.dart';

void main() {
  test('real Node API -> Dart disk generations -> server-offline independent recovery', () async {
    final repo = Directory.current.parent.absolute.path;
    final root = await Directory.systemTemp.createTemp(
      'sumoer-preservation-e2e-',
    );
    final source = Directory('${root.path}/server');
    await source.create();
    final desktop = Directory('${root.path}/desktop');
    await desktop.create();
    final envFile = File('${root.path}/server.env');
    final token =
        'synthetic-preservation-only-${DateTime.now().microsecondsSinceEpoch}';
    await envFile.writeAsString(
      'SUMOER_ACCESS_TOKEN=$token\nSUMOER_TRUSTED_ORIGINS=https://localhost\n',
    );
    final providerEnv = Platform.environment['SUMOER_BACKUP_PROVIDER_ENV'];
    if (providerEnv != null) {
      final copied = await Process.run('node', [
        '-e',
        r'''
        const fs=require('node:fs'),dotenv=require('dotenv');const values=dotenv.parse(fs.readFileSync(process.argv[1]));
        const allowed=['DEEPSEEK_API_KEY','DEEPSEEK_BASE_URL','ARK_API_KEY','ARK_BASE_URL','ARK_EMBEDDING_MODEL','ARK_EMBEDDING_DIMS'];
        fs.appendFileSync(process.argv[2],allowed.filter(k=>values[k]).map(k=>k+'='+JSON.stringify(values[k])).join('\n')+'\n');
      ''',
        providerEnv,
        envFile.path,
      ], workingDirectory: repo);
      expect(copied.exitCode, 0);
    }
    await File('${desktop.path}/.env.local')
        .writeAsString('# isolated offline recovery\n');
    final fixture = Platform.environment['SUMOER_BACKUP_FIXTURE'];
    if (fixture != null) {
      for (final name in [
        'conversations.db',
        'mem0-history.db',
        'mem0-vectors.db',
        'mem0-vectors_entities.db',
        'persona.md',
      ]) {
        await File('$fixture/$name').copy('${source.path}/$name');
      }
    } else {
      final result = await Process.run('node', [
        '--input-type=module',
        '-e',
        '''
        import {DatabaseSync} from 'node:sqlite'; import fs from 'node:fs'; import path from 'node:path';
        const root=process.argv[1];
        for(const name of ['conversations.db','mem0-history.db','mem0-vectors.db','mem0-vectors_entities.db']) {const db=new DatabaseSync(path.join(root,name));db.exec('CREATE TABLE preserved(id TEXT, value TEXT)');db.prepare('INSERT INTO preserved VALUES (?,?)').run('same-id','original utterance');db.close();}
        fs.writeFileSync(path.join(root,'persona.md'),'existing persona');
      ''',
        source.path,
      ], workingDirectory: repo);
      expect(result.exitCode, 0);
    }
    final cleanEnv = Map<String, String>.from(Platform.environment)
      ..removeWhere(
        (key, _) =>
            RegExp(r'^(SUMOER_|ARK_|DEEPSEEK_|DOUBAO_|MIMO_|OPENAI_|DOTENV_)')
                .hasMatch(key),
      );
    Process? server;
    SumoerApi? api;
    MemoryBackupService? service;
    final messages = <String>[];
    try {
      server = await Process.start(
        'node',
        ['$repo/scripts/start-server.mjs'],
        workingDirectory: root.path,
        environment: {
          ...cleanEnv,
          'SUMOER_ENV_PATH': envFile.path,
          'SUMOER_DATA_DIR': source.path,
          'SUMOER_PORT': '0',
        },
        includeParentEnvironment: false,
      );
      final ready = Completer<Map<String, dynamic>>();
      server.stdout
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .listen((line) {
            if (line.startsWith('SUMOER_SERVER_READY ')) {
              ready.complete(
                Map<String, dynamic>.from(
                  jsonDecode(line.substring(20)) as Map,
                ),
              );
            }
          });
      server.stderr.transform(utf8.decoder).listen(messages.add);
      unawaited(
        server.exitCode.then((code) {
          if (!ready.isCompleted) {
            ready.completeError(
              StateError('isolated server startup failed ($code)'),
            );
          }
        }),
      );
      final record = await ready.future.timeout(const Duration(seconds: 25));
      final uri = Uri.parse('http://127.0.0.1:${record['port']}');
      final rejected = SumoerApi(
        origin: uri,
        token: 'wrong',
        allowLoopbackHttp: true,
      );
      await expectLater(
        rejected.request('/api/memory-backup/revision'),
        throwsException,
      );
      rejected.close();
      api = SumoerApi(origin: uri, token: token, allowLoopbackHttp: true);
      final connection = await api.connection();
      final identity = connection['instance'] as Map;
      final sourceStore = '${identity['storeId']}',
          sourceIdentity = '${identity['dataIdentity']}';
      service = MemoryBackupService(
        userDataRoot: desktop,
        transport: ApiMemoryBackupTransport(api),
        pollInterval: const Duration(hours: 1),
      );
      service.start(
        expectedStoreId: sourceStore,
        expectedDataIdentity: sourceIdentity,
      );
      await service.syncNow();
      expect(service.status.errorCode, isNull);
      final complete = await service.listLatest();
      expect(complete, isNotNull);
      expect(complete!.manifest['files'], hasLength(5));
      if (providerEnv != null) {
        final base = await LocalBackend.readMemoryView(desktop.path, complete);
        final journal = MemorySyncJournal(
          userDataRoot: desktop,
          storeId: sourceStore,
          dataIdentity: sourceIdentity,
        );
        await journal.saveView(base);
        final first = Map<String, dynamic>.from(
          (base['memories'] as List).firstWhere(
            (item) => item['record']?['status'] == 'current',
          ),
        );
        final id = '${first['id']}', kind = '${first['kind']}';
        await journal.queueMemory(
          id: id,
          baseVersion: first['record']['version'],
          kind: 'update',
          card: {
            'title': '隔离副本同步验证',
            'content': '用户希望这份隔离测试副本完整保留原话和修改历史。',
            'kind': kind,
          },
          baseCard: first,
        );
        await api.updateMemory(id, {
          'title': '手机侧受控修改',
          'content': '用户希望这份隔离测试副本保留两边修改与来源。',
          'kind': kind,
        });
        await journal.flush(
          (body) => api!.request(
            '/api/memory-sync/operations',
            method: 'POST',
            body: body,
          ),
        );
        expect(await journal.conflicts(), hasLength(1));
        final conflict = (await journal.conflicts()).single;
        await journal.resolve(conflict['operationId'], true);
        await journal.flush(
          (body) => api!.request(
            '/api/memory-sync/operations',
            method: 'POST',
            body: body,
          ),
        );
        expect(await journal.conflicts(), isEmpty);
        expect(await journal.pendingCount(), 0);
        final updated = (await api.memories())['memories'] as List;
        expect(
          updated.firstWhere((item) => item['id'] == id)['title'],
          '隔离副本同步验证',
        );
        final version = updated.firstWhere(
          (item) => item['id'] == id,
        )['record']['version'];
        await journal.flush(
          (body) => api!.request(
            '/api/memory-sync/operations',
            method: 'POST',
            body: body,
          ),
        );
        expect(
          ((await api.memories())['memories'] as List).firstWhere(
            (item) => item['id'] == id,
          )['record']['version'],
          version,
        );
        await api.deleteMemory(id);
        await service.syncNow();
        final newest = (await service.listLatest())!;
        final remoteView = await LocalBackend.readMemoryView(
          desktop.path,
          newest,
        );
        final projected = await journal.projectView(remoteView);
        expect(
          (projected['memories'] as List).any((item) => item['id'] == id),
          false,
        );
      }
      final firstRevision = service.status.revision;
      await api.request(
        '/api/persona',
        method: 'PUT',
        body: {'content': 'updated persona retained on desktop'},
      );
      await service.syncNow();
      expect(service.status.revision, isNot(firstRevision));
      expect((await service.listGenerations()).length, greaterThanOrEqualTo(2));
      final newest = (await service.listLatest())!;
      service.dispose();
      api.close();
      api = null;
      server.kill();
      await server.exitCode;
      server = null;
      final restore = await Process.run('node', [
        '$repo/scripts/restore-memory-backup.cjs',
        '--user-data-root=${desktop.path}',
        '--generation=${newest.directory.path}',
        '--store-id=$sourceStore',
        '--data-identity=$sourceIdentity',
      ], workingDirectory: repo);
      expect(
        restore.exitCode,
        0,
        reason: 'offline restore must succeed without running server',
      );
      final profile = jsonDecode('${restore.stdout}') as Map;
      expect(profile['storeId'], isNot(sourceStore));
      expect(
        await File('${profile['userDataRoot']}/data/persona.md').readAsString(),
        'updated persona retained on desktop',
      );
      for (final entry in newest.manifest['files']) {
        expect(
          await File('${profile['userDataRoot']}/data/${entry['name']}')
              .readAsBytes(),
          await File('${newest.directory.path}/${entry['name']}').readAsBytes(),
        );
      }
      final safety = await Process.run('node', [
        '--input-type=module',
        '-e',
        '''
        import {DatabaseSync} from 'node:sqlite';import path from 'node:path';
        const db=new DatabaseSync(path.join(process.argv[1],'data','conversations.db'),{readOnly:true});
        const forbidden=db.prepare("SELECT count(*) AS n FROM app_state WHERE key='phone.devices.v1' OR key='lan.active.sessions.v1'").get().n;
        if(forbidden)process.exitCode=1;db.close();
      ''',
        '${profile['userDataRoot']}',
      ], workingDirectory: repo);
      expect(safety.exitCode, 0);
      if (fixture != null) {
        final preserved = await Process.run('node', [
          '--input-type=module',
          '-e',
          '''
          import {DatabaseSync} from 'node:sqlite';import path from 'node:path';import assert from 'node:assert/strict';
          const source=new DatabaseSync(path.join(process.argv[1],'conversations.db'),{readOnly:true});
          const recovered=new DatabaseSync(path.join(process.argv[2],'data','conversations.db'),{readOnly:true});
          const sql='SELECT id,session_id,role,content,segments_json,playback_json,operation_id,created_at FROM turns ORDER BY id';
          assert.deepEqual(recovered.prepare(sql).all(),source.prepare(sql).all());
          const ledger=db=>db.prepare("SELECT value FROM app_state WHERE key='sumoer.memory-ledger.v2'").get()?.value;
          if(process.argv[3]==='mutated') {const a=JSON.parse(ledger(source)),b=JSON.parse(ledger(recovered));for(const id of Object.keys(a.records)){assert(b.records[id]);assert.deepEqual(b.versions[id].slice(0,a.versions[id].length),a.versions[id]);}}else assert.equal(ledger(recovered),ledger(source));source.close();recovered.close();
          for(const name of process.argv[3]==='mutated'?[]:['mem0-history.db','mem0-vectors.db','mem0-vectors_entities.db']) {
            const a=new DatabaseSync(path.join(process.argv[1],name),{readOnly:true});const b=new DatabaseSync(path.join(process.argv[2],'data',name),{readOnly:true});
            const tables=a.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
            for(const {name:table} of tables){const escaped='"'+table.replaceAll('"','""')+'"';assert.deepEqual(b.prepare('SELECT * FROM '+escaped+' ORDER BY rowid').all(),a.prepare('SELECT * FROM '+escaped+' ORDER BY rowid').all());}a.close();b.close();
          }
        ''',
          fixture,
          '${profile['userDataRoot']}',
          providerEnv != null ? 'mutated' : 'unchanged',
        ], workingDirectory: repo);
        expect(
          preserved.exitCode,
          0,
          reason: 'all original utterances, IDs, ledger versions and backend rows must survive actual wire and offline restore',
        );
      }
      expect(messages.join(), isNot(contains(token)));
      if (Platform.isWindows &&
          Platform.environment['SUMOER_FLUTTER_BACKEND_ROOT'] != null) {
        final local = LocalBackend();
        SumoerApi? restoredApi;
        try {
          final runtime = await local.start([
            '--sumoer-user-data-dir=${profile['userDataRoot']}',
          ]);
          expect(runtime, isNotNull);
          restoredApi = SumoerApi(
            origin: Uri.parse('${runtime!['serviceUrl']}'),
            token: '${runtime['accessToken']}',
            allowLoopbackHttp: true,
          );
          final connected = await restoredApi.connection();
          expect((connected['instance'] as Map)['storeId'], profile['storeId']);
          final cards = await restoredApi.request('/api/memories');
          expect(cards['memories'], isA<List>());
          if (fixture != null) {
            expect((cards['memories'] as List).length, greaterThan(0));
          }
          expect(
            cards['available'],
            false,
            reason: 'offline display must not require provider configuration',
          );
        } finally {
          restoredApi?.close();
          await local.close();
        }
      }
    } finally {
      service?.dispose();
      api?.close();
      if (server != null) {
        server.kill();
        await server.exitCode;
      }
      await root.delete(recursive: true);
    }
  }, timeout: const Timeout(Duration(minutes: 2)));
}
