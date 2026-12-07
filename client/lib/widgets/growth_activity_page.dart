import 'package:flutter/material.dart';

import '../data/sumoer_api.dart';

typedef _Json = Map<String, dynamic>;
_Json _map(dynamic value) =>
    value is Map ? Map<String, dynamic>.from(value) : {};
List<_Json> _list(dynamic value) =>
    value is List ? value.whereType<Map>().map(_map).toList() : [];
String _text(dynamic value) => value is String ? value : '';

/// Read-only stories and original receipts from the currently paired service.
class GrowthActivityPage extends StatefulWidget {
  const GrowthActivityPage({super.key, required this.api});
  final SumoerApi api;

  @override
  State<GrowthActivityPage> createState() => _GrowthActivityPageState();
}

class _GrowthActivityPageState extends State<GrowthActivityPage> {
  // The approved reading preview uses warm paper and quiet green accents.
  static final _readingTheme = ThemeData(
    useMaterial3: true,
    fontFamily: 'Microsoft YaHei',
    scaffoldBackgroundColor: const Color(0xfff5f2eb),
    colorScheme: ColorScheme.fromSeed(
      seedColor: const Color(0xff426454),
      brightness: Brightness.light,
      surface: const Color(0xfffffef9),
      onSurface: const Color(0xff292e2a),
      primary: const Color(0xff294834),
      outlineVariant: const Color(0xffdad8ce),
    ),
  );
  String _kind = 'stories';
  List<_Json> _items = [];
  String? _next;
  String? _storyKind;
  int _selected = 0;
  int _generation = 0;
  bool _busy = false;
  bool _retryMore = false;
  bool _legacy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  String _path(String kind, String? cursor) {
    final query = <String, String>{
      if (kind != 'stories') 'kind': kind,
      if (kind == 'stories' && cursor != null && _storyKind != null)
        'kind': _storyKind!,
      'limit': '12',
      'before': ?cursor,
    };
    return Uri(
      path: kind == 'stories' ? '/api/growth/stories' : '/api/growth/activity',
      queryParameters: query,
    ).toString();
  }

  Future<void> _load({bool more = false}) async {
    final generation = ++_generation;
    final kind = _kind;
    setState(() {
      _busy = true;
      _retryMore = more;
      _error = null;
    });
    try {
      var actualKind = kind;
      _Json result;
      var legacy = false;
      try {
        result = await widget.api.request(_path(kind, more ? _next : null));
      } on SumoerApiException catch (error) {
        if (kind != 'stories' ||
            more ||
            ![404, 501].contains(error.statusCode)) {
          rethrow;
        }
        // An older service has receipts, but cannot supply narrative evidence.
        actualKind = 'growth';
        legacy = true;
        result = await widget.api.request(_path(actualKind, null));
      }
      if (!mounted || generation != _generation) return;
      setState(() {
        _kind = actualKind;
        if (actualKind == 'stories' &&
            ['growth', 'memory'].contains(result['kind'])) {
          _storyKind = result['kind'] as String;
        }
        if (!more) {
          _items = [];
          _selected = 0;
          _legacy = legacy;
        }
        final ids = _items.map((item) => item['id']).toSet();
        _items.addAll(
          _list(result['items']).where((item) => ids.add(item['id'])),
        );
        final next = result['next'];
        _next = next == null || '$next'.isEmpty ? null : '$next';
      });
    } catch (error) {
      if (!mounted || generation != _generation) return;
      setState(() {
        _error = error is SumoerApiException && error.statusCode == 401
            ? '当前连接已失效，请返回设置检查服务连接。'
            : '这次没有读到记录，请检查连接后重试。';
      });
    } finally {
      if (mounted && generation == _generation) setState(() => _busy = false);
    }
  }

  void _switch(String kind) {
    if (_kind == kind || _busy) return;
    setState(() {
      _kind = kind;
      _items = [];
      _selected = 0;
      _next = null;
      _legacy = false;
      if (kind == 'stories') _storyKind = null;
    });
    _load();
  }

  Widget _paragraph(String value, {TextStyle? style}) => Padding(
    padding: const EdgeInsets.only(bottom: 10),
    child: SelectionArea(child: Text(value, style: style)),
  );

  Widget _heading(String value) => Padding(
    padding: const EdgeInsets.only(bottom: 8),
    child: Text(value, style: _readingTheme.textTheme.titleMedium),
  );

  Widget _quotes(List<_Json> quotes, String key) => ExpansionTile(
    key: PageStorageKey('growth-source-$key'),
    tilePadding: EdgeInsets.zero,
    title: Text('对照原话（${quotes.length} 条）'),
    children: [
      if (quotes.isEmpty) _paragraph('此记录没有保存可展示的原话，不代表当时没有发生对话。'),
      for (final quote in quotes)
        Container(
          width: double.infinity,
          margin: const EdgeInsets.only(bottom: 12),
          padding: const EdgeInsets.only(left: 12),
          decoration: BoxDecoration(
            border: Border(
              left: BorderSide(color: _readingTheme.colorScheme.outlineVariant),
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '${switch (quote['speaker']) {
                  'user' => '你',
                  'assistant' => '助手',
                  _ => '原话',
                }}'
                '${_text(quote['at']).isEmpty ? '' : ' · ${quote['at']}'}'
                '${quote['turnId'] == null ? '' : ' · #${quote['turnId']}'}',
                style: _readingTheme.textTheme.bodySmall,
              ),
              _paragraph(_text(quote['text'])),
              if (quote['evidence'] == false) _paragraph('相邻回复，仅供上下文'),
              if (quote['recognitionStatus'] == 'pending')
                _paragraph('语音识别待核对 · 这段转写尚未确认'),
              if (quote['recognitionStatus'] == 'unknown')
                _paragraph('语音核对状态未知 · 不作为已确认转写'),
            ],
          ),
        ),
    ],
  );

  Widget _card(_Json card) => Padding(
    padding: const EdgeInsets.only(bottom: 14),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (_text(card['title']).isNotEmpty) _heading(_text(card['title'])),
        _paragraph(
          _text(card['content']).isEmpty
              ? '此记录没有保存正文。'
              : _text(card['content']),
        ),
        Text(
          [
            if (card['version'] != null) '第 ${card['version']} 版',
            if (_text(card['status']).isNotEmpty)
              '保存状态：${const {'current': '当前有效', 'candidate': '候选', 'archived': '已归档'}[card['status']] ?? card['status']}',
          ].join(' · '),
          style: _readingTheme.textTheme.bodySmall,
        ),
      ],
    ),
  );

  List<_Json> _cards(dynamic value) {
    if (value is List) return _list(value);
    final card = _map(value);
    return card.isEmpty ? [] : [card];
  }

  Widget _article(_Json item) {
    final story = _kind == 'stories';
    final steps = _list(item['steps']);
    final saved = story ? _list(item['saved']) : _list(item['stored']);
    final after = _cards(item['after']);
    final before = _cards(item['before']);
    final compared = _list(item['compared']);
    final results = saved.isNotEmpty ? saved : after;
    return Material(
      key: ValueKey('growth-article-${item['id']}'),
      color: _readingTheme.colorScheme.surface,
      shape: RoundedRectangleBorder(
        side: BorderSide(color: _readingTheme.colorScheme.outlineVariant),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Padding(
        padding: EdgeInsets.all(
          MediaQuery.sizeOf(context).width < 550 ? 20 : 36,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _paragraph(
              '${_text(item['at'])}${story ? ' ／ 相处手记' : ' ／ 历史整理回执'}',
              style: _readingTheme.textTheme.bodySmall,
            ),
            Text(
              _text(item['title']).isEmpty ? '这次留下的记录' : _text(item['title']),
              style: _readingTheme.textTheme.headlineMedium?.copyWith(
                fontFamily: 'serif',
                height: 1.4,
              ),
            ),
            const SizedBox(height: 12),
            if (story && _text(item['summary']).isNotEmpty)
              _paragraph(
                _text(item['summary']),
                style: _readingTheme.textTheme.titleMedium,
              ),
            if (!story) _paragraph('以下是当时保存的整理回执，不据此补写互动经过或后来的使用情况。'),
            const SizedBox(height: 16),
            if (story)
              for (var i = 0; i < steps.length; i++)
                Container(
                  padding: const EdgeInsets.only(left: 18, bottom: 20),
                  decoration: BoxDecoration(
                    border: Border(
                      left: BorderSide(
                        width: 2,
                        color: _readingTheme.colorScheme.primary.withValues(
                          alpha: .4,
                        ),
                      ),
                    ),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (_text(steps[i]['at']).isNotEmpty)
                        _paragraph(
                          _text(steps[i]['at']),
                          style: _readingTheme.textTheme.bodySmall,
                        ),
                      _heading(_text(steps[i]['title'])),
                      _paragraph(_text(steps[i]['detail'])),
                      _quotes(_list(steps[i]['quotes']), '${item['id']}-$i'),
                    ],
                  ),
                )
            else
              _quotes(_list(item['input']), '${item['id']}-receipt'),
            Container(
              padding: const EdgeInsets.all(18),
              decoration: BoxDecoration(
                color: _readingTheme.colorScheme.primary.withValues(alpha: .07),
                borderRadius: BorderRadius.circular(6),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _heading('实际保存了什么'),
                  if (results.isEmpty)
                    _paragraph('此记录没有可展示的保存正文，不能据此认定已经写入记忆。')
                  else
                    ...results.map(_card),
                  if (!story && _text(item['reason']).isNotEmpty)
                    _paragraph(_text(item['reason'])),
                  if (!story && _text(item['status']).isNotEmpty)
                    _paragraph('回执状态：${item['status']}'),
                ],
              ),
            ),
            if (before.isNotEmpty ||
                compared.isNotEmpty ||
                _list(item['reasons']).isNotEmpty)
              ExpansionTile(
                key: PageStorageKey('growth-old-${item['id']}'),
                tilePadding: EdgeInsets.zero,
                title: const Text('对照旧卡与整理依据'),
                children: [
                  if (before.isNotEmpty) _heading('修改前'),
                  ...before.map(_card),
                  if (compared.isNotEmpty) _heading('当时核对的旧卡'),
                  ...compared.map(_card),
                  for (final reason in _list(item['reasons'])) ...[
                    if (_text(reason['content']).isNotEmpty)
                      _paragraph(_text(reason['content'])),
                    if (_text(reason['reason']).isNotEmpty)
                      _paragraph(_text(reason['reason'])),
                  ],
                ],
              ),
            if (item['limits'] is List)
              for (final limit in item['limits'] as List)
                if (_text(limit).isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 16),
                    child: _paragraph(
                      _text(limit),
                      style: _readingTheme.textTheme.bodyMedium,
                    ),
                  ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) =>
      Theme(data: _readingTheme, child: _buildPage());

  Widget _buildPage() => Scaffold(
    appBar: AppBar(
      title: const Text('助手的成长'),
      actions: [
        IconButton(
          tooltip: '刷新记录',
          onPressed: _busy ? null : () => _load(),
          icon: const Icon(Icons.refresh),
        ),
      ],
    ),
    body: Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 890),
        child: ListView(
          key: const PageStorageKey('growth-page-scroll'),
          padding: EdgeInsets.all(
            MediaQuery.sizeOf(context).width < 550 ? 12 : 30,
          ),
          children: [
            _paragraph('语音陪伴助手 ／ 相处手记', style: _readingTheme.textTheme.labelLarge),
            _paragraph('从真实对话回看她怎样回应，以及最后留下了什么。'),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (final entry in const {
                  'stories': '相处手记',
                  'growth': '历史成长回执',
                  'memory': '历史记忆整理',
                }.entries)
                  ChoiceChip(
                    label: Text(entry.value),
                    selected: _kind == entry.key,
                    onSelected: _busy ? null : (_) => _switch(entry.key),
                  ),
              ],
            ),
            if (_legacy)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 12),
                child: Text('当前服务尚未提供相处手记，下面保留展示旧版真实回执。'),
              ),
            if (_busy) const LinearProgressIndicator(),
            if (_error != null) ...[
              const SizedBox(height: 16),
              Text(_error!),
              TextButton(
                onPressed: () => _load(more: _retryMore),
                child: const Text('重试'),
              ),
            ],
            if (!_busy && _error == null && _items.isEmpty)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 24),
                child: Text(
                  _kind == 'stories'
                      ? '当前没有可展示的相处手记。可以查看历史整理回执；未补写没有证据的经过。'
                      : '当前没有可展示的这类回执，不代表从未发生过交互。',
                ),
              ),
            if (_items.isNotEmpty) ...[
              const SizedBox(height: 18),
              Row(
                children: [
                  IconButton(
                    tooltip: '上一条',
                    onPressed: _selected > 0
                        ? () => setState(() => _selected--)
                        : null,
                    icon: const Icon(Icons.chevron_left),
                  ),
                  Expanded(
                    child: DropdownButton<int>(
                      isExpanded: true,
                      value: _selected,
                      items: [
                        for (var i = 0; i < _items.length; i++)
                          DropdownMenuItem(
                            value: i,
                            child: Text(
                              _text(_items[i]['title']).isEmpty
                                  ? '记录 ${i + 1}'
                                  : _text(_items[i]['title']),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                      ],
                      onChanged: (value) {
                        if (value != null) setState(() => _selected = value);
                      },
                    ),
                  ),
                  IconButton(
                    tooltip: '下一条',
                    onPressed: _selected + 1 < _items.length
                        ? () => setState(() => _selected++)
                        : null,
                    icon: const Icon(Icons.chevron_right),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              _article(_items[_selected]),
            ],
            if (_next != null)
              TextButton(
                onPressed: _busy ? null : () => _load(more: true),
                child: const Text('加载更早记录'),
              ),
          ],
        ),
      ),
    ),
  );
}
