import 'package:flutter/material.dart';

import '../app_controller.dart';
import '../data/memory_backup.dart';

String _date(DateTime value) {
  final d = value.toLocal();
  String two(int n) => n.toString().padLeft(2, '0');
  return '${d.year}-${two(d.month)}-${two(d.day)} ${two(d.hour)}:${two(d.minute)}';
}

/// Shared by settings and cold startup, so recovery never requires a server.
class MemoryBackupCard extends StatelessWidget {
  const MemoryBackupCard({super.key, required this.model, this.onOpenOffline});
  final AppController model;
  final Future<void> Function()? onOpenOffline;

  bool get _busy =>
      model.calling ||
      model.sending ||
      model.connecting ||
      model.restoringMemory;

  Future<void> _restore(BuildContext context) async {
    if (_busy) return;
    List<MemoryBackupGeneration> generations;
    try {
      generations = await model.memoryBackupGenerations();
    } catch (_) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('暂时无法读取完整副本，原有资料仍保留。请稍后重试。')),
        );
      }
      return;
    }
    if (!context.mounted) return;
    if (generations.isEmpty) {
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('尚无可恢复的完整副本，请连接服务器后保存。')));
      return;
    }
    var selected = generations.first;
    final accepted = await showDialog<bool>(
      context: context,
      builder: (dialog) => StatefulBuilder(
        builder: (context, setState) => AlertDialog(
          title: const Text('从电脑里的副本恢复'),
          content: SizedBox(
            width: 440,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    '将已验证的完整副本恢复到独立保全目录。只保全文件，不运行本机聊天服务，不切换当前连接，也不写入服务器。',
                  ),
                  const SizedBox(height: 16),
                  const Text('不需要服务器在线。聊天、人设、记忆和提示词的日常修改仍以服务器为准。'),
                  const SizedBox(height: 16),
                  const Text('选择保存时间'),
                  for (final generation in generations)
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      leading: Icon(
                        identical(selected, generation)
                            ? Icons.radio_button_checked
                            : Icons.radio_button_off,
                      ),
                      title: Text(_date(generation.completedAt)),
                      subtitle: const Text('已验证的完整副本'),
                      onTap: () => setState(() => selected = generation),
                    ),
                ],
              ),
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialog, false),
              child: const Text('取消'),
            ),
            ListenableBuilder(
              listenable: model,
              builder: (_, _) => FilledButton(
                onPressed: _busy ? null : () => Navigator.pop(dialog, true),
                child: const Text('恢复到保全目录'),
              ),
            ),
          ],
        ),
      ),
    );
    if (accepted != true || _busy) return;
    final restored = await model.restoreMemoryBackup(selected);
    if (context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            restored ? '已恢复到保全目录，原有资料仍保留。' : '恢复未完成，原有资料仍保留。请检查保存情况后重试。',
          ),
        ),
      );
    }
  }

  String _side(Object? value) {
    if (value == null) return '这条记忆已删除';
    if (value is Map) {
      if (value['kind'] == 'delete') return '删除这条记忆';
      final card = value['card'];
      if (card is Map) {
        return '${card['title'] ?? ''}\n${card['content'] ?? ''}'.trim();
      }
      final record = value['record'];
      return '${value['content'] ?? value['text'] ?? value['memory'] ?? (record is Map ? record['content'] : null) ?? value['title'] ?? '此项内容为空'}';
    }
    return '$value';
  }

  Future<void> _resolve(BuildContext context, String id, bool local) async {
    if (_busy) return;
    final ok = await model.resolveMemorySyncConflict(id, local);
    if (!ok && context.mounted) {
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('这项修改暂未同步，请重连后再次选择。')));
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: model,
    builder: (context, _) {
      final status = model.memoryBackupStatus;
      final conflicts = model.memorySyncConflicts;
      final saved = status.lastSuccessAt;
      final state = status.syncing
          ? (saved == null ? '正在保存第一份完整副本…' : '正在保存新记忆… · 上一完整副本仍然可用')
          : saved == null
          ? '尚无完整副本 · 连接成功后开始保存'
          : status.errorCode != null || status.stale
          ? '下次连接会自动补齐'
          : '已跟上服务器';
      return Card(
        margin: const EdgeInsets.symmetric(vertical: 16),
        child: Padding(
          padding: const EdgeInsets.all(22),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                saved == null ? '把记忆保存到这台电脑' : '记忆已保存到这台电脑',
                style: const TextStyle(fontSize: 18),
              ),
              const SizedBox(height: 8),
              Text(
                '${saved == null ? '' : '最后保存：${_date(saved)} · '}$state',
                style: TextStyle(color: Theme.of(context).colorScheme.primary),
              ),
              const SizedBox(height: 8),
              const Text('包含记忆、原话、修改历史和人设。电脑开着并连接服务器时自动保存；离线后，下次连接会补齐。'),
              if (model.preservedMemoryDirectory != null)
                SelectableText('本次恢复的保全目录：${model.preservedMemoryDirectory}'),
              if (model.memorySyncPendingCount > 0)
                Padding(
                  padding: const EdgeInsets.only(top: 8),
                  child: Text('${model.memorySyncPendingCount} 项电脑修改等待同步'),
                ),
              Wrap(
                spacing: 8,
                runSpacing: 4,
                children: [
                  OutlinedButton(
                    onPressed: _busy || status.syncing
                        ? null
                        : model.syncMemoryBackup,
                    child: Text(status.syncing ? '正在同步…' : '立即同步'),
                  ),
                  TextButton(
                    onPressed: _busy ? null : () => _restore(context),
                    child: const Text('从本地副本恢复'),
                  ),
                  TextButton(
                    onPressed: model.openMemoryBackupDirectory,
                    child: const Text('打开保存位置'),
                  ),
                  if (onOpenOffline != null && model.canUseOfflineMemory)
                    TextButton(
                      onPressed: _busy ? null : onOpenOffline,
                      child: const Text('只读查看保全副本'),
                    ),
                ],
              ),
              if (conflicts.isNotEmpty)
                ExpansionTile(
                  tilePadding: EdgeInsets.zero,
                  title: Text('${conflicts.length} 项修改需要选择'),
                  children: [
                    const Text('有修改尚未同步，请逐项核对。选择服务器内容后，电脑原修改仍留作草稿。'),
                    for (final item in conflicts)
                      Builder(
                        builder: (context) {
                          final conflict = item['conflict'] is Map
                              ? item['conflict'] as Map
                              : const {};
                          final rejected =
                              item['status'] == 'rejected' ||
                              !conflict.containsKey('remote');
                          final remote = conflict['remote'];
                          final retracted =
                              remote is Map && remote['status'] == 'retracted';
                          return Padding(
                            padding: const EdgeInsets.symmetric(vertical: 12),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                const Text('电脑修改'),
                                SelectableText(
                                  _side(conflict['local'] ?? item['operation']),
                                ),
                                const SizedBox(height: 8),
                                const Text('服务器修改'),
                                if (retracted)
                                  const Text('服务器已撤回，电脑草稿已保留')
                                else if (rejected)
                                  const Text('需重新核对，原修改保留')
                                else
                                  SelectableText(_side(conflict['remote'])),
                                Wrap(
                                  spacing: 8,
                                  children: [
                                    TextButton(
                                      onPressed: _busy || rejected || retracted
                                          ? null
                                          : () => _resolve(
                                              context,
                                              '${item['operationId']}',
                                              true,
                                            ),
                                      child: const Text('采用电脑修改'),
                                    ),
                                    TextButton(
                                      onPressed: _busy
                                          ? null
                                          : () => _resolve(
                                              context,
                                              '${item['operationId']}',
                                              false,
                                            ),
                                      child: const Text('保留服务器修改'),
                                    ),
                                  ],
                                ),
                              ],
                            ),
                          );
                        },
                      ),
                  ],
                ),
              ExpansionTile(
                tilePadding: EdgeInsets.zero,
                title: const Text('保存情况'),
                children: [
                  const Text(
                    '保留当前完整副本和此前副本。服务器停止后，可只读查看或恢复到保全目录；电脑不会自动运行另一套资料。',
                  ),
                  if (status.errorCode != null)
                    const Padding(
                      padding: EdgeInsets.only(top: 8),
                      child: Text('本次保存未完成，已有完整副本仍保留。请检查连接或电脑可用空间后重试。'),
                    ),
                ],
              ),
            ],
          ),
        ),
      );
    },
  );
}
