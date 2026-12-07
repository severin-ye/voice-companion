import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/memory_backup.dart';
import 'package:sumoer/widgets/memory_backup_card.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const connectionFile = String.fromEnvironment('SUMOER_LIVE_CONNECTION_FILE');
  const backupRoot = String.fromEnvironment('SUMOER_LIVE_BACKUP_ROOT');
  const receiptFile = String.fromEnvironment('SUMOER_LIVE_RECEIPT_FILE');
  const saveConnection = bool.fromEnvironment('SUMOER_LIVE_SAVE_CONNECTION');
  testWidgets(
    'cloud complete snapshot and native desktop saved status',
    (tester) async {
      // Explicit live acceptance only: no cloud edits, local backend or microphone.
      // Saving the real selected connection needs an additional opt-in define.
      if (!saveConnection) SharedPreferences.setMockInitialValues({});
      const channel = MethodChannel('sumoer/credentials');
      for (final value in ['connection-probe', '']) {
        final bytes = await channel.invokeMethod<Uint8List>('encrypt', {
          'context': 'connection-probe',
          'bytes': Uint8List.fromList(utf8.encode(value)),
        });
        expect(bytes, isNotNull);
        final plain = await channel.invokeMethod<Uint8List>('decrypt', {
          'context': 'connection-probe',
          'bytes': bytes,
        });
        expect(utf8.decode(plain!), value);
      }
      final connection = jsonDecode(await File(connectionFile).readAsString());
      final model = AppController(
        memoryBackupFactory: (_, transport, changed) => MemoryBackupService(
          userDataRoot: Directory(backupRoot),
          transport: transport,
          onStatus: changed,
        ),
      );
      try {
        expect(
          await model.connect(
            connection['origin'],
            connection['token'],
            persist: saveConnection,
          ),
          isTrue,
          reason: model.error,
        );
        expect(model.health?['appVersion'], '13.2.0');
        final deadline = DateTime.now().add(const Duration(minutes: 2));
        while ((!model.canUseOfflineMemory ||
                model.memoryBackupStatus.lastSuccessAt == null) &&
            DateTime.now().isBefore(deadline)) {
          await model.syncMemoryBackup();
          await tester.pump(const Duration(milliseconds: 200));
          await Future<void>.delayed(const Duration(milliseconds: 200));
        }
        expect(model.memoryBackupStatus.lastSuccessAt, isNotNull);
        expect(model.memoryBackupStatus.errorCode, isNull);
        expect(model.canUseOfflineMemory, isTrue);
        expect(model.memories.length, greaterThan(100));
        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: SingleChildScrollView(
                child: MemoryBackupCard(model: model),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('记忆已保存到这台电脑'), findsOneWidget);
        expect(find.text('立即同步'), findsOneWidget);
        expect(find.text('从本地副本恢复'), findsOneWidget);
        expect(find.text('打开保存位置'), findsOneWidget);
        expect(await model.openOfflineMemory(), isTrue);
        expect(model.offlineMemoryMode, isTrue);
        expect(model.historyTotal, greaterThanOrEqualTo(1235));
        final generations = await model.memoryBackupGenerations();
        expect(generations, isNotEmpty);
        await File(receiptFile).writeAsString(
          jsonEncode({
            'version': model.health?['appVersion'],
            'storeId': model.memorySyncStoreId,
            'memories': model.memories.length,
            'turns': model.historyTotal,
            'lastSuccessAt': model.memoryBackupStatus.lastSuccessAt!
                .toIso8601String(),
            'generation': generations.first.directory.path,
            'snapshotId': generations.first.manifest['snapshotId'],
            'nativeSavedStatusVerified': true,
            'offlineReadVerified': true,
            'productionEdits': 0,
          }),
        );
      } finally {
        await tester.pumpWidget(const SizedBox.shrink());
        await model.shutdown();
        model.dispose();
      }
    },
    skip: connectionFile.isEmpty || backupRoot.isEmpty || receiptFile.isEmpty,
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
