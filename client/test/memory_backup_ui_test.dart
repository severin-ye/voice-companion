import 'dart:io';
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/memory_backup.dart';
import 'package:sumoer/memory_view.dart';
import 'package:sumoer/widgets/memory_backup_card.dart';

class BackupModel extends AppController {
  @override
  Future<bool> refreshPersona() async => true;
  String store = 'store-before';
  @override
  String? get memorySyncStoreId => store;
  int? capturedVersion;
  Map<String, dynamic>? capturedCard;
  String? capturedStore, capturedPersona;
  @override
  Future<bool> saveMemory(
    String id,
    String title,
    String content,
    String kind, {
    int? baseVersion,
    Map<String, dynamic>? baseCard,
    String? expectedStoreId,
  }) async {
    capturedVersion = baseVersion;
    capturedCard = baseCard;
    capturedStore = expectedStoreId;
    return true;
  }

  @override
  Future<bool> deleteMemory(
    String id, {
    int? baseVersion,
    Map<String, dynamic>? baseCard,
    String? expectedStoreId,
  }) async {
    capturedVersion = baseVersion;
    capturedCard = baseCard;
    capturedStore = expectedStoreId;
    return true;
  }

  @override
  Future<bool> savePersona(
    String content, {
    String? baseContent,
    String? expectedStoreId,
    String? expectedSource,
  }) async {
    capturedPersona = baseContent;
    capturedStore = expectedStoreId;
    return true;
  }

  @override
  bool get memoryBackupVisible => true;
  @override
  bool get canUseOfflineMemory => true;
  @override
  int get memorySyncPendingCount => 2;
  @override
  List<Map<String, dynamic>> get memorySyncConflicts => conflicts;
  List<Map<String, dynamic>> conflicts = [];
  int syncCalls = 0, directoryCalls = 0, restoreCalls = 0;
  String? resolved;
  bool? useLocal;
  @override
  Future<void> syncMemoryBackup() async {
    syncCalls++;
  }

  @override
  Future<void> openMemoryBackupDirectory() async {
    directoryCalls++;
  }

  @override
  Future<bool> openOfflineMemory() async {
    offlineMemoryMode = true;
    update();
    return true;
  }

  @override
  Future<List<MemoryBackupGeneration>> memoryBackupGenerations() async => [
    MemoryBackupGeneration(
      Directory('unused'),
      {},
      DateTime(2026, 10, 21, 1, 25),
    ),
    MemoryBackupGeneration(
      Directory('unused-older'),
      {},
      DateTime(2026, 10, 20, 1, 25),
    ),
  ];
  @override
  Future<bool> restoreMemoryBackup(MemoryBackupGeneration generation) async {
    restoreCalls++;
    return true;
  }

  @override
  Future<bool> resolveMemorySyncConflict(String operationId, bool local) async {
    resolved = operationId;
    useLocal = local;
    return true;
  }
}

class WaitingPersonaModel extends BackupModel {
  final ready = Completer<bool>();
  @override
  Future<bool> refreshPersona() => ready.future;
}

void main() {
  testWidgets('persona editor waits for fresh server content before opening', (
    tester,
  ) async {
    final model = WaitingPersonaModel()
      ..health = {'ok': true}
      ..persona = '旧缓存';
    await tester.binding.setSurfaceSize(const Size(1000, 1100));
    await tester.pumpWidget(SumoerApp(model: model));
    await tester.tap(find.text('设置').last);
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('人设'));
    await tester.tap(find.widgetWithText(TextButton, '编辑').last);
    await tester.pump();
    expect(find.byType(AlertDialog), findsNothing);
    model.persona = '刚从服务器读取';
    model.ready.complete(true);
    await tester.pumpAndSettle();
    expect(find.text('刚从服务器读取'), findsOneWidget);
    await tester.tap(find.text('取消').last);
    await tester.pumpAndSettle();
    await tester.pumpWidget(const SizedBox());
    model.dispose();
    await tester.binding.setSurfaceSize(null);
  });
  for (final deleting in [false, true]) {
    testWidgets(
      'memory dialog captures original base before refresh deleting=$deleting',
      (tester) async {
        final model = BackupModel()..health = {'ok': true};
        final card = <String, dynamic>{
          'id': 'm1',
          'title': '原始记忆',
          'content': '开窗时读到的内容',
          'kind': 'fact',
          'record': {'version': 1, 'status': 'current'},
        };
        model.memories = [card];
        await tester.binding.setSurfaceSize(const Size(1000, 1100));
        await tester.pumpWidget(SumoerApp(model: model));
        await tester.tap(find.text('记忆').last);
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const ValueKey('memoryStatus-review')));
        await tester.pumpAndSettle();
        await tester.ensureVisible(
          find.byKey(
            ValueKey(deleting ? 'memory-delete-m1' : 'memory-edit-m1'),
          ),
        );
        await tester.tap(
          find.byKey(
            ValueKey(deleting ? 'memory-delete-m1' : 'memory-edit-m1'),
          ),
        );
        await tester.pumpAndSettle();
        (card['record'] as Map)['version'] = 2;
        card['content'] = '服务器后来更新的内容';
        model.store = 'store-after';
        model.update();
        await tester.pump();
        await tester.tap(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.text(deleting ? '删除' : '保存'),
          ),
        );
        await tester.pumpAndSettle();
        expect(model.capturedVersion, 1);
        expect(model.capturedCard?['content'], '开窗时读到的内容');
        expect(model.capturedCard?['record']?['version'], 1);
        expect(model.capturedStore, 'store-before');
        await tester.pumpWidget(const SizedBox());
        model.dispose();
        await tester.binding.setSurfaceSize(null);
      },
    );
  }
  testWidgets('persona editor keeps opening content and source after refresh', (
    tester,
  ) async {
    final model = BackupModel()
      ..health = {'ok': true}
      ..persona = '打开时的人设';
    await tester.binding.setSurfaceSize(const Size(1000, 1100));
    await tester.pumpWidget(SumoerApp(model: model));
    await tester.tap(find.text('设置').last);
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('人设'));
    await tester.tap(find.widgetWithText(TextButton, '编辑').last);
    await tester.pumpAndSettle();
    model.persona = '服务器新的人设';
    model.store = 'store-after';
    model.update();
    await tester.pump();
    await tester.tap(
      find.descendant(of: find.byType(AlertDialog), matching: find.text('保存')),
    );
    await tester.pumpAndSettle();
    expect(model.capturedPersona, '打开时的人设');
    expect(model.capturedStore, 'store-before');
    await tester.pumpWidget(const SizedBox());
    model.dispose();
    await tester.binding.setSurfaceSize(null);
  });
  testWidgets(
    'server retraction cannot be resurrected by local conflict choice',
    (tester) async {
      final model = BackupModel()
        ..conflicts = [
          {
            'operationId': 'withdrawn',
            'conflict': {
              'local': {'content': '本机草稿'},
              'remote': {'memory': '旧的服务器内容', 'status': 'retracted'},
            },
          },
        ];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(child: MemoryBackupCard(model: model)),
          ),
        ),
      );
      await tester.tap(find.text('1 项修改需要选择'));
      await tester.pumpAndSettle();
      expect(find.text('服务器已撤回，电脑草稿已保留'), findsOneWidget);
      expect(
        tester
            .widget<TextButton>(find.widgetWithText(TextButton, '采用电脑修改'))
            .onPressed,
        isNull,
      );
      expect(
        tester
            .widget<TextButton>(find.widgetWithText(TextButton, '保留服务器修改'))
            .onPressed,
        isNotNull,
      );
      await tester.pumpWidget(const SizedBox());
      model.dispose();
    },
  );
  testWidgets(
    'rejected edits retain draft and cannot overwrite missing remote',
    (tester) async {
      final model = BackupModel()
        ..conflicts = [
          {
            'operationId': 'rejected1',
            'status': 'rejected',
            'errorCode': 'invalid_operation',
            'operation': {
              'card': {'title': '原修改', 'content': '原有电脑草稿'},
            },
          },
        ];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(child: MemoryBackupCard(model: model)),
          ),
        ),
      );
      await tester.tap(find.text('1 项修改需要选择'));
      await tester.pumpAndSettle();
      expect(find.text('需重新核对，原修改保留'), findsOneWidget);
      expect(find.textContaining('原有电脑草稿'), findsOneWidget);
      expect(
        tester
            .widget<TextButton>(find.widgetWithText(TextButton, '采用电脑修改'))
            .onPressed,
        isNull,
      );
      await tester.ensureVisible(find.text('保留服务器修改'));
      await tester.tap(find.text('保留服务器修改'));
      await tester.pumpAndSettle();
      expect(model.resolved, 'rejected1');
      expect(model.useLocal, false);
      await tester.pumpWidget(const SizedBox());
      model.dispose();
    },
  );
  testWidgets('preservation status and actions stay clear and callable', (
    tester,
  ) async {
    final model = BackupModel()
      ..memoryBackupStatus = MemoryBackupStatus(
        lastSuccessAt: DateTime(2026, 10, 21, 1, 25),
        stale: false,
      );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: MemoryBackupCard(model: model)),
      ),
    );
    expect(find.text('记忆已保存到这台电脑'), findsOneWidget);
    expect(find.textContaining('2026-10-21 01:25'), findsOneWidget);
    expect(find.textContaining('2 项电脑修改等待同步'), findsOneWidget);
    await tester.tap(find.text('立即同步'));
    await tester.tap(find.text('打开保存位置'));
    expect(model.syncCalls, 1);
    expect(model.directoryCalls, 1);
    await tester.pumpWidget(const SizedBox());
    model.dispose();
  });
  testWidgets('restore needs selection and preservation confirmation', (
    tester,
  ) async {
    final model = BackupModel();
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: MemoryBackupCard(model: model)),
      ),
    );
    await tester.tap(find.text('从本地副本恢复'));
    await tester.pumpAndSettle();
    expect(find.textContaining('独立保全目录'), findsOneWidget);
    expect(find.textContaining('不需要服务器在线'), findsOneWidget);
    expect(find.text('2026-10-20 01:25'), findsOneWidget);
    expect(model.restoreCalls, 0);
    await tester.tap(find.text('恢复到保全目录'));
    await tester.pumpAndSettle();
    expect(model.restoreCalls, 1);
    await tester.pumpWidget(const SizedBox());
    model.dispose();
  });
  for (final busy in ['calling', 'sending', 'connecting', 'restoring']) {
    testWidgets('restore disabled during $busy', (tester) async {
      final model = BackupModel();
      if (busy == 'calling') model.callState = 'active';
      if (busy == 'sending') model.sending = true;
      if (busy == 'connecting') model.connecting = true;
      if (busy == 'restoring') model.restoringMemory = true;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: MemoryBackupCard(model: model)),
        ),
      );
      expect(
        tester
            .widget<TextButton>(find.widgetWithText(TextButton, '从本地副本恢复'))
            .onPressed,
        isNull,
      );
      await tester.pumpWidget(const SizedBox());
      model.dispose();
    });
  }
  testWidgets('conflicts show both edits and require explicit choice', (
    tester,
  ) async {
    final model = BackupModel()
      ..conflicts = [
        {
          'operationId': 'op1',
          'operation': {'kind': 'update'},
          'conflict': {
            'local': {'content': '电脑原文'},
            'remote': {'content': '服务器原文'},
          },
        },
      ];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(child: MemoryBackupCard(model: model)),
        ),
      ),
    );
    await tester.tap(find.text('1 项修改需要选择'));
    await tester.pumpAndSettle();
    expect(find.text('电脑原文'), findsOneWidget);
    expect(find.text('服务器原文'), findsOneWidget);
    expect(model.resolved, isNull);
    await tester.ensureVisible(find.text('采用电脑修改'));
    await tester.tap(find.text('采用电脑修改'));
    await tester.pumpAndSettle();
    expect(model.resolved, 'op1');
    expect(model.useLocal, true);
    await tester.pumpWidget(const SizedBox());
    model.dispose();
  });
  testWidgets('cold startup opens local memory and guards disconnected chat', (
    tester,
  ) async {
    final model = BackupModel();
    await tester.binding.setSurfaceSize(const Size(1000, 1000));
    await tester.pumpWidget(SumoerApp(model: model));
    expect(find.text('服务地址'), findsOneWidget);
    expect(find.text('电脑生成的连接凭证'), findsNothing);
    await tester.ensureVisible(find.text('只读查看保全副本'));
    await tester.tap(find.text('只读查看保全副本'));
    await tester.pumpAndSettle();
    expect(
      tester.widget<NavigationBar>(find.byType(NavigationBar)).selectedIndex,
      1,
    );
    expect(find.text('离线保全副本 · 只读；聊天和修改请连接服务器'), findsOneWidget);
    expect(tester.widget<MemoryView>(find.byType(MemoryView)).readOnly, isTrue);
    await tester.tap(find.text('通话').last);
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<IconButton>(
            find.widgetWithIcon(IconButton, Icons.send_outlined),
          )
          .onPressed,
      isNull,
    );
    await tester.pumpWidget(const SizedBox());
    model.dispose();
    await tester.binding.setSurfaceSize(null);
  });
}
