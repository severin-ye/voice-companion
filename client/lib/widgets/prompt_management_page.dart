import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../app_controller.dart';
import '../data/sumoer_api.dart';
import 'owner_prompt_page.dart';

/// An editing session belongs to the service and identity captured on opening.
class PromptManagementPage extends StatefulWidget {
  const PromptManagementPage({super.key, required this.model});
  final AppController model;

  @override
  State<PromptManagementPage> createState() => _PromptManagementPageState();
}

class _PromptManagementPageState extends State<PromptManagementPage> {
  late final SumoerApi _api;
  late final String _source;
  final _text = TextEditingController();
  final _search = TextEditingController();
  Map<String, dynamic>? _snapshot, _entry;
  String _base = '', _query = '', _group = '全部';
  String? _personaSource, _personaStore, _error;
  bool _busy = true, _blocked = false, _changedService = false;
  bool _allowPop = false;
  bool get _dirty => _entry != null && _text.text != _base;
  bool get _sameService {
    try {
      return identical(widget.model.api, _api) &&
          widget.model.personaEditSource == _source &&
          !widget.model.offlineMemoryMode;
    } catch (_) {
      return false;
    }
  }

  List<Map<String, dynamic>> get _entries =>
      ((_snapshot?['entries'] as List?) ?? [])
          .map((e) => Map<String, dynamic>.from(e as Map))
          .toList();
  bool get _canWrite =>
      !_busy &&
      !_blocked &&
      !_changedService &&
      _sameService &&
      widget.model.connected &&
      (_snapshot?['activeCalls'] ?? 0) == 0 &&
      !widget.model.calling &&
      !widget.model.hosting &&
      !widget.model.sending;

  @override
  void initState() {
    super.initState();
    _api = widget.model.api;
    _source = widget.model.personaEditSource;
    widget.model.addListener(_modelChanged);
    _text.addListener(_edited);
    _load();
  }

  void _edited() {
    if (mounted) setState(() {});
  }

  void _modelChanged() {
    if (!mounted) return;
    setState(() {
      if (!_sameService) {
        _changedService = true;
        _error = '连接已更换，草稿已保留。请复制草稿后关闭此页，在当前服务重新打开。';
      }
    });
  }

  @override
  void dispose() {
    widget.model.removeListener(_modelChanged);
    _text.removeListener(_edited);
    _text.dispose();
    _search.dispose();
    super.dispose();
  }

  void _checkService() {
    if (!_sameService || _changedService) {
      throw const SumoerApiException('changed', statusCode: 412);
    }
  }

  Map<String, dynamic> _validate(Map<String, dynamic> value) {
    if (value['schemaVersion'] != 1 ||
        value['revision'] is! String ||
        value['storeId'] is! String ||
        value['activeCalls'] is! num ||
        value['entries'] is! List) {
      throw const SumoerApiException('invalid response');
    }
    for (final entry in value['entries'] as List) {
      if (entry is! Map ||
          entry['id'] is! String ||
          entry['text'] is! String ||
          entry['editMode'] is! String) {
        throw const SumoerApiException('invalid entry');
      }
    }
    if (_snapshot != null && value['storeId'] != _snapshot!['storeId']) {
      throw const SumoerApiException('changed', statusCode: 412);
    }
    return value;
  }

  String _message(Object e) {
    final code = e is SumoerApiException ? e.statusCode : null;
    if (code == 404 || code == 405) return '当前服务暂不支持提示词管理，请先更新服务端。草稿已保留。';
    if (code == 409) return '其他设备已修改内容，或通话正在进行。草稿已保留，请结束通话后重新加载核对。';
    if (code == 412) return '连接已更换，草稿已保留。请复制后关闭此页并重新打开。';
    if (code == 401 || code == 403) return '当前连接没有操作权限。草稿已保留，请检查服务连接。';
    if (code == 400 || code == 422) return '内容未保存，请检查正文和变量。草稿已保留。';
    return '暂时无法核对服务端状态，草稿已保留。请检查连接后重新加载。';
  }

  Future<bool> _confirm(String title, String message, String action) async =>
      await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(title),
          content: SingleChildScrollView(child: Text(message)),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: Text(action),
            ),
          ],
        ),
      ) ??
      false;

  Future<bool> _discard() async =>
      !_dirty || await _confirm('放弃未保存的修改？', '草稿尚未保存，请先复制需要保留的内容。', '放弃修改');

  Future<void> _load({bool confirm = false}) async {
    if (confirm && !await _discard()) return;
    if (!mounted) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      _checkService();
      final value = _validate(await _api.request('/api/prompts'));
      _checkService();
      if (!mounted) return;
      _snapshot = value;
      _blocked = false;
      if (_entry != null) {
        final matching = _entries.where((e) => e['id'] == _entry!['id']);
        _entry = matching.isEmpty ? null : matching.first;
        if (_entry != null) await _prepareEntry(_entry!);
      }
    } catch (e) {
      if (mounted) {
        _error = _message(e);
        _blocked = true;
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _prepareEntry(Map<String, dynamic> entry) async {
    var content = entry['text'] as String;
    if (entry['editMode'] == 'persona') {
      _checkService();
      if (!await widget.model.refreshPersona()) {
        throw const SumoerApiException('persona unavailable');
      }
      _checkService();
      content = widget.model.persona;
      _personaSource = widget.model.personaEditSource;
      _personaStore = widget.model.memorySyncStoreId;
    }
    if (!mounted) return;
    _entry = entry;
    _base = content;
    _text.text = content;
  }

  Future<void> _select(Map<String, dynamic> entry) async {
    if (_busy || _entry?['id'] == entry['id'] || !await _discard()) return;
    if (!mounted) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await _prepareEntry(entry);
    } catch (e) {
      if (mounted) _error = _message(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _save() async {
    if (!_canWrite || !_dirty || _entry == null) return;
    final entry = _entry!, draft = _text.text;
    final mode = entry['editMode'];
    if (mode != 'template' && mode != 'persona') return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      _checkService();
      if (mode == 'persona') {
        if (!await widget.model.savePersona(
          draft,
          baseContent: _base,
          expectedStoreId: _personaStore,
          expectedSource: _personaSource,
        )) {
          throw const SumoerApiException('persona conflict', statusCode: 409);
        }
        _checkService();
        if (!await widget.model.refreshPersona()) {
          throw const SumoerApiException('readback failed');
        }
        _checkService();
        if (widget.model.persona != draft.trim() ||
            widget.model.personaHasLocalDraft) {
          throw const SumoerApiException('readback not confirmed');
        }
        final value = _validate(await _api.request('/api/prompts'));
        _checkService();
        if (!mounted) return;
        _snapshot = value;
        _base = widget.model.persona;
        _text.text = _base;
      } else {
        final value = _validate(
          await _api.request(
            '/api/prompts/${Uri.encodeComponent(entry['id'] as String)}',
            method: 'PUT',
            body: {'revision': _snapshot!['revision'], 'text': draft},
          ),
        );
        _checkService();
        await _readBack(value, entry['id'] as String, draft);
      }
      if (mounted) _notice('修改已保存并核对');
    } catch (e) {
      if (mounted) {
        _error = _message(e);
        _blocked = true;
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _readBack(
    Map<String, dynamic> written,
    String id,
    String expected,
  ) async {
    final read = _validate(await _api.request('/api/prompts'));
    _checkService();
    final entry = (read['entries'] as List)
        .cast<Map>()
        .where((e) => e['id'] == id)
        .firstOrNull;
    if (read['revision'] != written['revision'] || entry?['text'] != expected) {
      throw const SumoerApiException('readback conflict', statusCode: 409);
    }
    if (!mounted) return;
    _snapshot = read;
    _entry = Map<String, dynamic>.from(entry!);
    _base = expected;
    _text.text = expected;
    _blocked = false;
  }

  Future<void> _restore({String? revision}) async {
    if (!_canWrite || _entry?['editMode'] != 'template') return;
    if (!await _confirm(
      '恢复提示词？',
      '${revision == null ? '恢复打包默认正文' : '恢复所选历史正文'}，会替换当前草稿并形成新的修改历史。',
      '确认恢复',
    )) {
      return;
    }
    if (!mounted || !_canWrite) return;
    final id = _entry!['id'] as String;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      _checkService();
      final result = _validate(
        await _api.request(
          '/api/prompts/${Uri.encodeComponent(id)}/restore',
          method: 'POST',
          body: {
            'revision': _snapshot!['revision'],
            'targetRevision': ?revision,
          },
        ),
      );
      _checkService();
      final restored = (result['entries'] as List).cast<Map>().firstWhere(
        (e) => e['id'] == id,
      );
      await _readBack(result, id, restored['text'] as String);
      if (mounted) _notice('已恢复并核对，修改历史已保留');
    } catch (e) {
      if (mounted) {
        _error = _message(e);
        _blocked = true;
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _notice(String message) {
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(message)));
  }

  String _historyLabel(Map history) {
    final action = switch (history['action']) {
      'default' => '初始默认',
      'save' => '保存',
      'restore' => '恢复',
      _ => '修改',
    };
    if (history['action'] == 'default') return action;
    final date = DateTime.tryParse('${history['updatedAt']}')?.toLocal();
    return date == null
        ? '$action · ${history['updatedAt']}'
        : '$action · ${date.toString().split('.').first}';
  }

  Future<void> _preview({bool contextPreview = false}) async {
    if (_busy || !_sameService || _changedService) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      _checkService();
      final value = contextPreview
          ? await _api.request('/api/prompts/context')
          : await _api.request(
              '/api/prompts/preview',
              method: 'POST',
              body: {'id': _entry!['id'], 'text': _text.text},
            );
      _checkService();
      if (!mounted) return;
      setState(() => _busy = false);
      await showDialog<void>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(contextPreview ? '当前主上下文预览' : '草稿预览'),
          content: SizedBox(
            width: 720,
            child: SingleChildScrollView(
              child: SelectionArea(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      contextPreview
                          ? '仅查看当前服务的 system 与 tools；未包含当前消息、对话历史和工具返回。'
                          : '仅渲染草稿，不保存、不调用模型。',
                    ),
                    const SizedBox(height: 16),
                    Text(
                      contextPreview
                          ? 'System\n${value['system']}\n\nTools\n${const JsonEncoder.withIndent('  ').convert(value['tools'])}\n\n${value['dynamicNotes'] ?? ''}'
                          : '${value['text']}',
                    ),
                    if (!contextPreview &&
                        (value['unresolved'] as List? ?? []).isNotEmpty)
                      Text('尚未填入：${(value['unresolved'] as List).join('、')}'),
                  ],
                ),
              ),
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('关闭'),
            ),
          ],
        ),
      );
    } catch (e) {
      if (mounted) _error = _message(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _owner() async {
    if (_busy || !_sameService || _changedService) return;
    await Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => OwnerPromptPage(api: _api)));
    if (mounted) await _load();
  }

  Future<void> _leave() async {
    if (_busy || !await _discard() || !mounted) return;
    setState(() => _allowPop = true);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) Navigator.of(context).pop();
    });
  }

  Widget _catalog() {
    final groups = {'全部', ..._entries.map((e) => '${e['group']}')};
    final filtered = _entries.where(
      (e) =>
          (_group == '全部' || e['group'] == _group) &&
          '${e['title']} ${e['description']} ${e['usage']} ${e['text']}'
              .toLowerCase()
              .contains(_query.toLowerCase()),
    );
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        TextField(
          controller: _search,
          decoration: const InputDecoration(
            labelText: '搜索提示词',
            prefixIcon: Icon(Icons.search),
          ),
          onChanged: (value) => setState(() => _query = value),
        ),
        const SizedBox(height: 12),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: groups
              .map(
                (group) => ChoiceChip(
                  label: Text(group),
                  selected: _group == group,
                  onSelected: (_) => setState(() => _group = group),
                ),
              )
              .toList(),
        ),
        const SizedBox(height: 12),
        if (filtered.isEmpty) const Text('没有匹配的提示词'),
        ...filtered.map(
          (e) => ListTile(
            selected: _entry?['id'] == e['id'],
            title: Text('${e['title']}'),
            subtitle: Text(
              '${e['group']} · ${e['status'] == 'compatibility'
                  ? '兼容分支'
                  : e['editMode'] == 'derived'
                  ? '派生内容'
                  : '当前使用'}',
            ),
            onTap: _busy ? null : () => _select(e),
          ),
        ),
      ],
    );
  }

  Widget _editor({required bool narrow}) {
    final entry = _entry!;
    final mode = entry['editMode'];
    final editable = mode == 'template' || mode == 'persona';
    final variables = (entry['variables'] as List? ?? []).join('、');
    return ListView(
      key: const Key('prompt-editor'),
      padding: const EdgeInsets.all(16),
      children: [
        if (narrow)
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton.icon(
              onPressed: _busy
                  ? null
                  : () async {
                      if (await _discard() && mounted) {
                        setState(() {
                          _entry = null;
                          _text.clear();
                        });
                      }
                    },
              icon: const Icon(Icons.arrow_back),
              label: const Text('返回列表'),
            ),
          ),
        Text(
          '${entry['title']}',
          style: Theme.of(context).textTheme.headlineSmall,
        ),
        const SizedBox(height: 10),
        Text('用途：${entry['description'] ?? ''}'),
        Text('使用时机：${entry['usage'] ?? ''}'),
        Text('来源：${entry['source'] ?? ''}'),
        if (entry['status'] == 'compatibility')
          const Text('兼容分支：仅在对应旧流程启用时使用。'),
        if (variables.isNotEmpty)
          Text('变量：$variables。请完整保留 {{变量名}}，运行时由当前内容填入。'),
        if (mode == 'derived')
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 12),
            child: Text('此内容由记忆生成。请返回记忆页修改对应记录，这里只读查看。'),
          ),
        if (mode == 'owner') ...[
          Text(
            entry['locked'] == true
                ? '自动修改已锁定；你仍可在原设定页手动编辑。'
                : '在原设定页手动编辑正文及锁定状态。',
          ),
          Align(
            alignment: Alignment.centerLeft,
            child: OutlinedButton(
              onPressed: _busy || !_sameService || _changedService
                  ? null
                  : _owner,
              child: const Text('打开年龄与亲密设定'),
            ),
          ),
        ],
        const SizedBox(height: 16),
        SizedBox(
          height: (MediaQuery.sizeOf(context).height * .45).clamp(200, 560),
          child: TextField(
            key: const Key('prompt-text'),
            controller: _text,
            readOnly: !editable || _busy,
            expands: true,
            maxLines: null,
            decoration: InputDecoration(
              labelText: editable ? '提示词正文' : '当前正文（只读）',
              alignLabelWithHint: true,
            ),
          ),
        ),
        const SizedBox(height: 12),
        if (_dirty) const Text('有未保存的修改'),
        if ((_snapshot?['activeCalls'] ?? 0) > 0 ||
            widget.model.calling ||
            widget.model.hosting ||
            widget.model.sending)
          const Text('通话或回复正在进行，请结束通话后重新加载，再保存提示词。'),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            if (editable)
              FilledButton(
                onPressed: _canWrite && _dirty && _text.text.trim().isNotEmpty
                    ? _save
                    : null,
                child: const Text('保存修改'),
              ),
            if (mode == 'template')
              OutlinedButton(
                onPressed: _busy || !_sameService || _changedService
                    ? null
                    : () => _preview(),
                child: const Text('预览草稿'),
              ),
            TextButton(
              onPressed: () async {
                await Clipboard.setData(ClipboardData(text: _text.text));
                if (mounted) _notice('草稿已复制');
              },
              child: const Text('复制草稿'),
            ),
            if (mode == 'template')
              TextButton(
                onPressed: _canWrite ? () => _restore() : null,
                child: const Text('恢复默认'),
              ),
          ],
        ),
        if (mode == 'template') ...[
          ExpansionTile(
            title: const Text('打包默认正文'),
            children: [
              Padding(
                padding: const EdgeInsets.all(12),
                child: SelectableText('${entry['defaultText'] ?? ''}'),
              ),
            ],
          ),
          ExpansionTile(
            title: const Text('修改历史'),
            children: [
              if ((entry['history'] as List? ?? []).isEmpty)
                const ListTile(title: Text('暂无修改历史')),
              ...(entry['history'] as List? ?? []).map(
                (h) => ExpansionTile(
                  title: Text(_historyLabel(h as Map)),
                  children: [
                    Padding(
                      padding: const EdgeInsets.all(12),
                      child: SelectableText('${h['text']}'),
                    ),
                    TextButton(
                      onPressed: _canWrite
                          ? () => _restore(revision: '${h['revision']}')
                          : null,
                      child: const Text('恢复此版本'),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ],
        const SizedBox(height: 32),
      ],
    );
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: _allowPop || (!_dirty && !_busy),
    onPopInvokedWithResult: (didPop, _) {
      if (!didPop) _leave();
    },
    child: Scaffold(
      appBar: AppBar(title: const Text('提示词管理')),
      body: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
            child: Text('当前服务：${_api.origin}'),
          ),
          if (_busy) const LinearProgressIndicator(),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.all(12),
              child: Text(_error!, key: const Key('prompt-error')),
            ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8),
            child: Wrap(
              spacing: 8,
              children: [
                TextButton(
                  onPressed: _busy || _changedService
                      ? null
                      : () => _load(confirm: true),
                  child: Text(_snapshot == null ? '重试加载' : '重新加载'),
                ),
                TextButton(
                  onPressed:
                      _busy ||
                          _snapshot == null ||
                          !_sameService ||
                          _changedService
                      ? null
                      : () => _preview(contextPreview: true),
                  child: const Text('查看主上下文'),
                ),
              ],
            ),
          ),
          Expanded(
            child: _snapshot == null
                ? Center(child: Text(_busy ? '正在加载提示词…' : '连接可用服务后重试'))
                : LayoutBuilder(
                    builder: (context, constraints) {
                      final narrow =
                          constraints.maxWidth < 800 ||
                          MediaQuery.textScalerOf(context).scale(1) > 1.5;
                      if (narrow) {
                        return _entry == null
                            ? _catalog()
                            : _editor(narrow: true);
                      }
                      return Row(
                        children: [
                          SizedBox(width: 290, child: _catalog()),
                          const VerticalDivider(width: 1),
                          Expanded(
                            child: _entry == null
                                ? const Center(child: Text('选择一项查看完整内容'))
                                : _editor(narrow: false),
                          ),
                        ],
                      );
                    },
                  ),
          ),
        ],
      ),
    ),
  );
}
