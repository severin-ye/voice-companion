import 'dart:convert';

import 'package:flutter/material.dart';

typedef MemoryCard = Map<String, dynamic>;
const memoryCategories = {
  'stable_fact': '稳定事实',
  'communication_preference': '沟通偏好',
  'current_concern': '近期牵挂',
  'event': '经历',
  'plan': '计划',
  'story': '故事',
  'rule': '记忆规则',
};
const memoryPriorities = {
  'P0': '优先记住',
  'P1': '重点记住',
  'P2': '按需回忆',
  'P3': '低频记忆',
};
Map memoryRecord(MemoryCard card) =>
    card['record'] is Map ? card['record'] as Map : const {};
String memoryBody(MemoryCard card) =>
    '${card['content'] ?? card['memory'] ?? memoryRecord(card)['memory'] ?? ''}';
String normalizedMemoryBody(String body) =>
    body.trim().replaceAll(RegExp(r'\s+'), ' ');
bool memoryHasSource(MemoryCard card) {
  final sources = memoryRecord(card)['sources'];
  return sources is List &&
      sources.any(
        (s) =>
            s is Map &&
            s['turnId'] != null &&
            '${s['quote'] ?? s['original'] ?? ''}'.trim().isNotEmpty,
      );
}

String memoryBucket(MemoryCard card, {DateTime? now}) {
  final r = memoryRecord(card);
  final status = r['status'] ?? card['status'];
  if (['historical', 'superseded', 'retracted'].contains(status) ||
      card['current'] == false) {
    return 'history';
  }
  if (status != 'current' ||
      !['direct', 'confirmed'].contains(r['evidenceStatus'])) {
    return 'review';
  }
  if (!memoryHasSource(card)) return 'review';
  final until = DateTime.tryParse('${r['validTo'] ?? ''}');
  final review = DateTime.tryParse('${r['reviewAfter'] ?? ''}');
  final from = DateTime.tryParse('${r['validFrom'] ?? ''}');
  final clock = now ?? DateTime.now();
  if (r['category'] != 'plan' &&
      ((until != null && !until.isAfter(clock)) ||
          (r['lifecycle'] == 'active' &&
              review != null &&
              !review.isAfter(clock)) ||
          (from != null && from.isAfter(clock)))) {
    return 'review';
  }
  if (r['world'] == null || r['subject'] == null) return 'review';
  return 'current';
}

String memoryEvidence(MemoryCard card) =>
    switch (memoryRecord(card)['evidenceStatus']) {
      'direct' => memoryHasSource(card) ? '有原话' : '原话待补',
      'confirmed' => memoryHasSource(card) ? '已核对' : '核对依据待补',
      'inferred' => '推断待核验',
      'conflicted' => '证据冲突',
      'legacy' => '旧记录未核验',
      _ => '证据待核验',
    };
String memoryPlanProgress(MemoryCard card) {
  final r = memoryRecord(card);
  const labels = {
    'not_started': '尚未开始',
    'unknown': '进度未确认',
    'in_progress': '进行中',
    'completed': '已完成',
    'cancelled': '已取消',
    'rescheduled': '已改期',
    'superseded': '已替代',
  };
  return labels[r['progress'] ?? r['planProgress']] ?? '进度未确认';
}

String memoryScope(MemoryCard card) {
  final r = memoryRecord(card);
  const subjects = {
    'user': '本人',
    'assistant': '语音陪伴助手',
    'other': '他人',
    'relationship': '双方关系',
    'story_character': '故事角色',
  };
  const worlds = {
    'real': '现实',
    'fictional': '虚构',
    'quoted': '转述',
    'hypothetical': '假设',
  };
  return '${subjects[r['subject']] ?? r['subject'] ?? '主体未标注'} · ${worlds[r['world']] ?? r['world'] ?? '范围未标注'}';
}

// Sorting accepts explicit instants only, matching the server contract.
DateTime? memorySortDate(Object? value) {
  if (value is! String) return null;
  final match = RegExp(
    r'^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$',
    caseSensitive: false,
  ).firstMatch(value);
  if (match == null) return null;
  final parts = [for (var i = 1; i <= 6; i++) int.parse(match.group(i)!)];
  final calendar = DateTime.utc(parts[0], parts[1], parts[2]);
  if (calendar.year != parts[0] ||
      calendar.month != parts[1] ||
      calendar.day != parts[2] ||
      parts[3] > 23 ||
      parts[4] > 59 ||
      parts[5] > 59) {
    return null;
  }
  final offset = RegExp(r'[+-](\d{2}):(\d{2})$').firstMatch(value);
  if (offset != null &&
      (int.parse(offset.group(1)!) > 23 || int.parse(offset.group(2)!) > 59)) {
    return null;
  }
  return DateTime.tryParse(value.toUpperCase());
}

String memoryDate(Object? value) {
  final date = DateTime.tryParse('${value ?? ''}');
  return date == null
      ? '日期未记录'
      : date.toLocal().toIso8601String().substring(0, 10);
}

String memoryShortTitle(MemoryCard card) {
  var title = '${card['title'] ?? ''}'.trim().replaceFirst(
    RegExp(r'^\s*[（(]?\d+[）).、\s]+'),
    '',
  );
  final body = normalizedMemoryBody(memoryBody(card));
  if (title.isEmpty ||
      normalizedMemoryBody(title) == body ||
      title.length > 30) {
    return '';
  }
  return title;
}

class MemoryGroup {
  MemoryGroup(this.originals, {List<MemoryCard>? matching})
    : matchingOriginals = matching ?? originals;
  final List<MemoryCard> originals;
  final List<MemoryCard> matchingOriginals;
  String get stableId =>
      (originals.map((c) => '${c['id']}').toList()..sort()).first;
  String? get sortPriority {
    final priorities =
        matchingOriginals
            .map((c) => '${memoryRecord(c)['priority']}')
            .where(memoryPriorities.containsKey)
            .toList()
          ..sort();
    return priorities.isEmpty ? null : priorities.first;
  }

  DateTime? date(String field, {required bool latest}) {
    final dates =
        matchingOriginals
            .map((c) => memorySortDate(c[field]))
            .whereType<DateTime>()
            .toList()
          ..sort();
    return dates.isEmpty
        ? null
        : latest
        ? dates.last
        : dates.first;
  }

  DateTime? get createdAt => date('createdAt', latest: false);
  DateTime? get updatedAt => date('updatedAt', latest: true);
  MemoryCard get representative {
    final ranked = [...originals]
      ..sort((a, b) {
        int score(MemoryCard c) => switch (memoryRecord(c)['evidenceStatus']) {
          'confirmed' => 3,
          'direct' => 2,
          _ => 0,
        };
        final evidence = score(b).compareTo(score(a));
        if (evidence != 0) return evidence;
        final date =
            (DateTime.tryParse('${memoryRecord(b)['recordedAt'] ?? ''}')
                        ?.millisecondsSinceEpoch ??
                    0)
                .compareTo(
                  DateTime.tryParse('${memoryRecord(a)['recordedAt'] ?? ''}')
                          ?.millisecondsSinceEpoch ??
                      0,
                );
        return date != 0 ? date : '${a['id']}'.compareTo('${b['id']}');
      });
    return ranked.first;
  }
}

List<MemoryGroup> groupMemories(List<MemoryCard> cards) {
  final groups = <String, List<MemoryCard>>{};
  for (var i = 0; i < cards.length; i++) {
    final c = cards[i],
        r = memoryRecord(c),
        body = normalizedMemoryBody(memoryBody(c));
    // Unknown scope is not evidence of equal scope. Keep these originals apart.
    final key =
        body.isEmpty ||
            r['world'] == null ||
            r['subject'] == null ||
            r['status'] == null
        ? 'unknown:$i'
        : jsonEncode([
            r['world'],
            r['subject'],
            r['status'],
            c['current'],
            memoryBucket(c),
            body,
          ]);
    groups.putIfAbsent(key, () => []).add(c);
  }
  return groups.values.map(MemoryGroup.new).toList();
}

List<MemoryGroup> filterMemoryGroups(
  List<MemoryGroup> groups, {
  String bucket = 'current',
  String category = 'all',
  String priority = 'all',
  String query = '',
}) {
  final needle = query.trim().toLowerCase();
  final result = <MemoryGroup>[];
  for (final group in groups) {
    final matching = group.originals.where((c) {
      final r = memoryRecord(c);
      return memoryBucket(c) == bucket &&
          (category == 'all' || r['category'] == category) &&
          (priority == 'all' || r['priority'] == priority) &&
          '${c['title'] ?? ''} ${memoryBody(c)} ${jsonEncode(r['sources'] ?? [])}'
              .toLowerCase()
              .contains(needle);
    }).toList();
    if (matching.isNotEmpty) {
      result.add(MemoryGroup(group.originals, matching: matching));
    }
  }
  return result;
}

List<MemoryGroup> sortMemoryGroups(
  List<MemoryGroup> groups, {
  String mode = 'importance',
  String order = 'desc',
}) => [...groups]
  ..sort((a, b) {
    int comparison;
    if (mode == 'created' || mode == 'updated') {
      final left = mode == 'created' ? a.createdAt : a.updatedAt;
      final right = mode == 'created' ? b.createdAt : b.updatedAt;
      if (left == null || right == null) {
        if (left != right) return left == null ? 1 : -1;
        comparison = 0;
      } else {
        comparison =
            left.millisecondsSinceEpoch.compareTo(
              right.millisecondsSinceEpoch,
            ) *
            (order == 'asc' ? 1 : -1);
      }
    } else {
      final left = a.sortPriority, right = b.sortPriority;
      if (left == null || right == null) {
        if (left != right) return left == null ? 1 : -1;
        comparison = 0;
      } else {
        comparison = left.compareTo(right) * (order == 'asc' ? -1 : 1);
      }
    }
    return comparison != 0 ? comparison : a.stableId.compareTo(b.stableId);
  });

class MemoryView extends StatefulWidget {
  const MemoryView({
    super.key,
    required this.memories,
    required this.onImport,
    required this.onRefresh,
    required this.onEdit,
    required this.onHistory,
    required this.onDelete,
    required this.onSource,
    this.sortMode = 'importance',
    this.sortOrder = 'desc',
    this.onSortChanged,
    this.readOnly = false,
  });
  final bool readOnly;
  final List<MemoryCard> memories;
  final String sortMode, sortOrder;
  final void Function(String mode, String order)? onSortChanged;
  final VoidCallback onImport, onRefresh;
  final void Function(MemoryCard) onEdit, onHistory, onDelete, onSource;
  @override
  State<MemoryView> createState() => _MemoryViewState();
}

class _MemoryViewState extends State<MemoryView> {
  String bucket = 'current', category = 'all', priority = 'all', query = '';
  final expanded = <String>{};
  late String sortMode = widget.sortMode, sortOrder = widget.sortOrder;
  @override
  void didUpdateWidget(covariant MemoryView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.sortMode != widget.sortMode) sortMode = widget.sortMode;
    if (oldWidget.sortOrder != widget.sortOrder) sortOrder = widget.sortOrder;
  }

  void setSort(String mode, String order) {
    setState(() {
      sortMode = mode;
      sortOrder = order;
    });
    widget.onSortChanged?.call(mode, order);
  }

  @override
  Widget build(BuildContext context) {
    final all = groupMemories(widget.memories);
    final filtered = sortMemoryGroups(
      filterMemoryGroups(
        all,
        bucket: bucket,
        category: category,
        priority: priority,
        query: query,
      ),
      mode: sortMode,
      order: sortOrder,
    );
    return CustomScrollView(
      key: const PageStorageKey('memory-view'),
      slivers: [
        SliverPadding(
          padding: const EdgeInsets.fromLTRB(20, 20, 20, 0),
          sliver: SliverToBoxAdapter(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  '记忆',
                  style: TextStyle(fontFamily: 'KaiTi', fontSize: 30),
                ),
                const Text(
                  '记住的意思，以及为什么记住',
                  style: TextStyle(color: Color(0xffa0b4a4), fontSize: 12),
                ),
                const SizedBox(height: 16),
                Row(
                  children: [
                    Expanded(
                      child: TextField(
                        key: const ValueKey('memorySearch'),
                        onChanged: (s) => setState(() => query = s),
                        decoration: const InputDecoration(
                          hintText: '搜索记忆或原话',
                          prefixIcon: Icon(Icons.search),
                        ),
                      ),
                    ),
                    IconButton(
                      onPressed: widget.readOnly ? null : widget.onImport,
                      tooltip: '导入记忆',
                      icon: const Icon(Icons.note_add_outlined),
                    ),
                    IconButton(
                      onPressed: widget.onRefresh,
                      tooltip: '刷新',
                      icon: const Icon(Icons.refresh),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  children: [
                    for (final entry in {
                      'current': '正在用',
                      'review': '待核验',
                      'history': '历史',
                    }.entries)
                      ChoiceChip(
                        key: ValueKey('memoryStatus-${entry.key}'),
                        label: Text(
                          '${entry.value} · ${all.where((g) => memoryBucket(g.representative) == entry.key).length}',
                        ),
                        selected: bucket == entry.key,
                        onSelected: (_) => setState(() => bucket = entry.key),
                      ),
                  ],
                ),
                const Divider(),
                Wrap(
                  spacing: 6,
                  runSpacing: 4,
                  children: [
                    for (final entry in {
                      'all': '全部用途',
                      ...memoryCategories,
                    }.entries)
                      FilterChip(
                        label: Text(entry.value),
                        selected: category == entry.key,
                        onSelected: (_) => setState(() => category = entry.key),
                      ),
                  ],
                ),
                const SizedBox(height: 8),
                DropdownButtonFormField<String>(
                  key: ValueKey(priority),
                  initialValue: priority,
                  isExpanded: true,
                  decoration: const InputDecoration(
                    labelText: '重要程度',
                    isDense: true,
                  ),
                  items: [
                    const DropdownMenuItem(value: 'all', child: Text('全部重要程度')),
                    for (final p in memoryPriorities.entries)
                      DropdownMenuItem(
                        value: p.key,
                        child: Text('${p.key} ${p.value}'),
                      ),
                  ],
                  onChanged: (s) => setState(() => priority = s ?? 'all'),
                ),
                const SizedBox(height: 12),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    for (final entry in const {
                      'importance': '重要性',
                      'created': '创建时间',
                      'updated': '更新时间',
                    }.entries)
                      ChoiceChip(
                        key: ValueKey('memory-sort-${entry.key}'),
                        label: Text(entry.value),
                        selected: sortMode == entry.key,
                        onSelected: (_) => setSort(entry.key, sortOrder),
                      ),
                    OutlinedButton.icon(
                      key: const ValueKey('memory-sort-direction'),
                      onPressed: () => setSort(
                        sortMode,
                        sortOrder == 'desc' ? 'asc' : 'desc',
                      ),
                      icon: Icon(
                        sortOrder == 'desc'
                            ? Icons.arrow_downward
                            : Icons.arrow_upward,
                        size: 16,
                      ),
                      label: Text(
                        sortMode == 'importance'
                            ? (sortOrder == 'desc' ? '高的在前' : '低的在前')
                            : (sortOrder == 'desc' ? '最新在前' : '最早在前'),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                Text(
                  bucket == 'current'
                      ? '相同内容合在一起显示，原记录和各自依据仍保留。'
                      : bucket == 'review'
                      ? '待核验或已到复核时间的内容，不能直接作为确定事实。'
                      : '保留被更新或撤回的记录，便于对照。',
                  style: const TextStyle(
                    fontSize: 12,
                    color: Color(0xffa0b4a4),
                  ),
                ),
                const SizedBox(height: 12),
              ],
            ),
          ),
        ),
        if (filtered.isEmpty)
          const SliverToBoxAdapter(
            child: Padding(
              padding: EdgeInsets.all(32),
              child: Text('没有匹配的记忆，试试其他用途或关键词。', textAlign: TextAlign.center),
            ),
          ),
        SliverPadding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
          sliver: SliverList.builder(
            itemCount: filtered.length,
            findChildIndexCallback: (key) {
              final index = filtered.indexWhere(
                (g) => key == ValueKey('memory-group-${g.stableId}'),
              );
              return index < 0 ? null : index;
            },
            itemBuilder: (_, i) => groupCard(filtered[i]),
          ),
        ),
        const SliverToBoxAdapter(
          child: Padding(
            padding: EdgeInsets.fromLTRB(22, 0, 22, 24),
            child: Text(
              '重要程度与证据分开：P3 表示低频回忆。有原话仍可能归纳有误，可以查看依据并纠正。',
              style: TextStyle(fontSize: 12, color: Color(0xffa0b4a4)),
            ),
          ),
        ),
      ],
    );
  }

  Widget tag(String text) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
    decoration: BoxDecoration(
      border: Border.all(color: const Color(0xff4a6052)),
      borderRadius: BorderRadius.circular(5),
    ),
    child: Text(text, style: const TextStyle(fontSize: 11)),
  );
  Widget metadata(MemoryCard c, {String? priorityOverride}) {
    final r = memoryRecord(c),
        p = priorityOverride ?? '${memoryRecord(c)['priority'] ?? ''}';
    return Wrap(
      spacing: 7,
      runSpacing: 7,
      children: [
        tag(memoryCategories[r['category']] ?? '用途未标注'),
        tag(
          memoryPriorities.containsKey(p)
              ? '$p ${memoryPriorities[p]}'
              : '重要程度未标注',
        ),
        tag(memoryEvidence(c)),
        tag(memoryScope(c)),
        if (r['category'] == 'plan') tag('计划：${memoryPlanProgress(c)}'),
        if (memoryBucket(c) == 'review') tag('待复核'),
        Text(memoryDate(r['recordedAt']), style: const TextStyle(fontSize: 11)),
      ],
    );
  }

  Widget actions(MemoryCard c) => Wrap(
    spacing: 8,
    children: [
      TextButton(
        key: ValueKey('memory-edit-${c['id']}'),
        onPressed: widget.readOnly ? null : () => widget.onEdit(c),
        child: const Text('编辑'),
      ),
      TextButton(
        key: ValueKey('memory-history-${c['id']}'),
        onPressed: () => widget.onHistory(c),
        child: const Text('修改历史'),
      ),
      TextButton(
        key: ValueKey('memory-delete-${c['id']}'),
        onPressed: widget.readOnly ? null : () => widget.onDelete(c),
        child: const Text('删除'),
      ),
    ],
  );
  Widget sourceDetails(MemoryCard c) {
    final r = memoryRecord(c),
        sources = r['sources'] is List ? r['sources'] as List : [];
    const life = {'session': '本次会话', 'active': '近期有效', 'durable': '长期，随纠正更新'};
    const intent = {
      'requested': '提出请求',
      'planned': '有此打算',
      'confirmed': '已确认承诺',
      'completed': '完成声明',
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('范围：${memoryScope(c)}'),
        Text('时效：${life[r['lifecycle']] ?? '未标注'}'),
        Text('记入：${memoryDate(r['recordedAt'])} · 版本：${r['version'] ?? '未记录'}'),
        if (r['validFrom'] != null) Text('有效起始：${memoryDate(r['validFrom'])}'),
        if (r['validTo'] != null) Text('有效截止：${memoryDate(r['validTo'])}'),
        if (r['reviewAfter'] != null)
          Text('复核时间：${memoryDate(r['reviewAfter'])}'),
        if (r['category'] == 'plan')
          Text(
            '意图：${intent[r['commitmentState']] ?? '未确认'} · 进度：${memoryPlanProgress(c)}',
          ),
        if (sources.isEmpty)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 10),
            child: Text('尚无可核对的原话；保留原记录，不据此认定已确认。'),
          ),
        for (var i = 0; i < sources.length; i++)
          if (sources[i] is Map)
            Builder(
              builder: (_) {
                final s = Map<String, dynamic>.from(sources[i] as Map);
                return Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Divider(),
                    SelectionArea(
                      child: Text('${s['quote'] ?? s['original'] ?? '原句未记录'}'),
                    ),
                    Text(
                      '来源：${s['sessionId'] ?? '会话未记录'} · 消息 ${s['turnId'] ?? '未记录'} · ${memoryDate(s['at'])}',
                      style: const TextStyle(fontSize: 11),
                    ),
                    TextButton(
                      key: ValueKey('memory-source-${c['id']}-$i'),
                      onPressed: () => widget.onSource(s),
                      child: const Text('查看来源消息'),
                    ),
                  ],
                );
              },
            ),
      ],
    );
  }

  Widget groupCard(MemoryGroup group) {
    final c = group.representative,
        id = group.stableId,
        title = memoryShortTitle(c);
    final multiple = group.originals.length > 1;
    return Card(
      key: ValueKey('memory-group-$id'),
      child: Padding(
        padding: const EdgeInsets.all(18),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (title.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Text(
                  title,
                  style: const TextStyle(fontFamily: 'KaiTi', fontSize: 22),
                ),
              ),
            SelectionArea(
              child: Text(memoryBody(c), style: const TextStyle(height: 1.8)),
            ),
            const SizedBox(height: 12),
            metadata(c, priorityOverride: group.sortPriority ?? 'unknown'),
            const SizedBox(height: 6),
            Text(
              '创建 ${memoryDate(group.createdAt)} · 更新 ${memoryDate(group.updatedAt)}',
              style: const TextStyle(fontSize: 11, color: Color(0xffa0b4a4)),
            ),
            ExpansionTile(
              // Expansion booleans must not share the scroll view's numeric storage.
              key: PageStorageKey('memory-evidence-${c['id']}'),
              tilePadding: EdgeInsets.zero,
              title: const Text('原话与依据', style: TextStyle(fontSize: 12)),
              children: [sourceDetails(c)],
            ),
            if (!multiple) actions(c),
            if (multiple) ...[
              TextButton(
                key: ValueKey('memory-originals-$id'),
                onPressed: () => setState(() {
                  if (!expanded.add(id)) expanded.remove(id);
                }),
                child: Text('${group.originals.length} 条相同记录 · 查看原件'),
              ),
              if (expanded.contains(id)) ...[
                const Text(
                  '以下操作只针对所选原件；其他原件继续保留。',
                  style: TextStyle(fontSize: 12),
                ),
                for (final original in group.originals)
                  Container(
                    key: ValueKey('memory-original-${original['id']}'),
                    margin: const EdgeInsets.only(top: 12),
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      border: Border.all(color: const Color(0xff35473e)),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          '${original['title'] ?? '原记录'} · ID ${original['id']}',
                          style: const TextStyle(fontWeight: FontWeight.w600),
                        ),
                        SelectionArea(child: Text(memoryBody(original))),
                        const SizedBox(height: 8),
                        metadata(original),
                        ExpansionTile(
                          key: PageStorageKey(
                            'memory-original-evidence-${original['id']}',
                          ),
                          tilePadding: EdgeInsets.zero,
                          title: const Text('这条原件的依据'),
                          children: [sourceDetails(original)],
                        ),
                        actions(original),
                      ],
                    ),
                  ),
              ],
            ],
          ],
        ),
      ),
    );
  }
}
