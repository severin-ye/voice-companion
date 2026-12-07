import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../data/sumoer_api.dart';

/// Captures one service instance for the whole editing session.
class OwnerPromptPage extends StatefulWidget {
  const OwnerPromptPage({super.key, required this.api});
  final SumoerApi api;

  @override
  State<OwnerPromptPage> createState() => _OwnerPromptPageState();
}

class _OwnerPromptPageState extends State<OwnerPromptPage> {
  final _text = TextEditingController();
  Map<String, dynamic>? _saved;
  bool _busy = true;
  bool _confirmingLock = false;
  bool _conflict = false;
  bool _uncertain = false;
  bool _allowPop = false;
  String? _error;
  bool get _dirty => _saved != null && _text.text != _saved!['text'];

  @override
  void initState() {
    super.initState();
    _text.addListener(_changed);
    _load();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _text.removeListener(_changed);
    _text.dispose();
    super.dispose();
  }

  Map<String, dynamic> _snapshot(Map<String, dynamic> value) {
    if (value['text'] is! String ||
        value['revision'] is! String ||
        value['locked'] is! bool) {
      throw const SumoerApiException('无效响应');
    }
    return value;
  }

  String _message(Object error) {
    final status = error is SumoerApiException ? error.statusCode : null;
    if (status == 401 || status == 403) return '当前连接没有操作权限，请检查服务连接。';
    if (status == 404 || status == 405) return '当前服务暂不支持此管理方式，请先更新服务端。';
    if (status == 409) return '服务端内容已经变化，草稿已保留。复制草稿后可重新加载最新内容。';
    if (status == 400 || status == 422) return '内容未保存，请检查正文是否为空或过长。';
    return '暂时无法确认服务端状态，草稿已保留。请检查连接后重试。';
  }

  Future<void> _load() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final value = _snapshot(await widget.api.request('/api/owner-prompt'));
      if (!mounted) return;
      _saved = value;
      _text.text = value['text'] as String;
      _conflict = false;
      _uncertain = false;
    } catch (error) {
      if (mounted) _error = _message(error);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<bool> _confirm(String title, String message, String action) async =>
      await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(title),
          content: Text(message),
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

  Future<void> _save() async {
    if (_busy || !_dirty || _conflict) return;
    await _mutate('/api/owner-prompt/manual', 'PUT', {'text': _text.text});
  }

  Future<void> _lock() async {
    if (_busy ||
        _dirty ||
        _conflict ||
        _uncertain ||
        _saved == null ||
        _saved!['locked'] == true) {
      return;
    }
    // Reserve the operation before opening the dialog: repeated taps cannot
    // open duplicate confirmations or dispatch duplicate writes.
    setState(() {
      _busy = true;
      _confirmingLock = true;
    });
    final confirmed = await _confirm(
      '锁定自动修改？',
      '锁定后，Agent 将永久不能自动修改这份设定，页面不提供解锁。你本人仍可在这里编辑并保存正文。仅锁定当前已保存的内容。',
      '确认锁定',
    );
    if (!mounted) return;
    _confirmingLock = false;
    if (!confirmed) {
      setState(() => _busy = false);
      return;
    }
    await _mutate('/api/owner-prompt/manual-lock', 'POST', {});
  }

  Future<void> _mutate(
    String path,
    String method,
    Map<String, dynamic> body,
  ) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final value = _snapshot(
        await widget.api.request(
          path,
          method: method,
          body: {
            ...body,
            'expectedRevision': _saved!['revision'],
            'manualConfirmed': true,
          },
        ),
      );
      if (!mounted) return;
      _saved = value;
      _uncertain = false;
      _text.text = value['text'] as String;
      ScaffoldMessenger.of(context).hideCurrentSnackBar();
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            path.endsWith('manual-lock') ? '已锁定自动修改，你仍可手动编辑。' : '设定已保存',
          ),
        ),
      );
    } catch (error) {
      if (!mounted) return;
      _error = _message(error);
      _conflict = error is SumoerApiException && error.statusCode == 409;
      _uncertain = true;
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _reload() async {
    if (_busy) return;
    if (_dirty &&
        !await _confirm('重新加载？', '重新加载会丢弃当前草稿，请先复制需要保留的内容。', '丢弃并重新加载')) {
      return;
    }
    if (mounted) await _load();
  }

  Future<void> _leave() async {
    if (_busy) return;
    if (_dirty && !await _confirm('放弃未保存的修改？', '正文尚未保存，离开会丢弃当前草稿。', '放弃并离开')) {
      return;
    }
    if (!mounted) return;
    setState(() => _allowPop = true);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) Navigator.of(context).pop();
    });
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: _allowPop || (!_dirty && !_busy),
    onPopInvokedWithResult: (didPop, result) {
      if (!didPop) _leave();
    },
    child: Scaffold(
      appBar: AppBar(title: const Text('年龄与亲密设定')),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 760),
          child: ListView(
            padding: const EdgeInsets.all(24),
            children: [
              Text(
                '当前服务：${widget.api.origin}',
                style: Theme.of(context).textTheme.bodySmall,
              ),
              const SizedBox(height: 16),
              if (_busy && !_confirmingLock) const LinearProgressIndicator(),
              if (_saved != null) ...[
                Card(
                  child: Padding(
                    padding: const EdgeInsets.all(20),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Icon(
                              _saved!['locked'] == true
                                  ? Icons.lock_outline
                                  : Icons.edit_outlined,
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Text(
                                _uncertain
                                    ? '服务端状态待确认'
                                    : _saved!['locked'] == true
                                    ? '自动修改已锁定'
                                    : '自动修改未锁定',
                                style: const TextStyle(fontSize: 20),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        const Text(
                          '你可以在这里手动编辑正文。锁定后仅禁止 Agent 自动修改，你仍可保存自己的修改。',
                        ),
                        if (_saved!['updatedAt'] is String) ...[
                          const SizedBox(height: 8),
                          Text(
                            '最后保存：${_saved!['updatedAt']}',
                            style: Theme.of(context).textTheme.bodySmall,
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: 16),
                TextField(
                  key: const Key('owner-prompt-text'),
                  controller: _text,
                  enabled: !_busy,
                  minLines: 10,
                  maxLines: 20,
                  maxLength: 32768,
                  decoration: const InputDecoration(
                    labelText: '设定正文',
                    alignLabelWithHint: true,
                  ),
                ),
                const SizedBox(height: 12),
                Wrap(
                  spacing: 12,
                  runSpacing: 12,
                  children: [
                    FilledButton(
                      onPressed:
                          !_busy &&
                              _dirty &&
                              !_conflict &&
                              _text.text.trim().isNotEmpty
                          ? _save
                          : null,
                      child: const Text('保存修改'),
                    ),
                    if (_saved!['locked'] != true)
                      OutlinedButton.icon(
                        onPressed:
                            !_busy && !_dirty && !_conflict && !_uncertain
                            ? _lock
                            : null,
                        icon: const Icon(Icons.lock_outline),
                        label: const Text('锁定自动修改'),
                      ),
                  ],
                ),
                if (_dirty)
                  const Padding(
                    padding: EdgeInsets.only(top: 12),
                    child: Text('有未保存的修改。请先保存，或重新加载以放弃草稿，再锁定自动修改。'),
                  ),
              ],
              if (_error != null)
                Padding(
                  padding: const EdgeInsets.only(top: 16),
                  child: Text(_error!, key: const Key('owner-prompt-error')),
                ),
              const SizedBox(height: 12),
              Wrap(
                spacing: 12,
                children: [
                  TextButton(
                    onPressed: _busy ? null : _reload,
                    child: Text(_saved == null ? '重试加载' : '重新加载'),
                  ),
                  if (_saved != null)
                    TextButton(
                      onPressed: () async {
                        await Clipboard.setData(
                          ClipboardData(text: _text.text),
                        );
                        if (context.mounted) {
                          ScaffoldMessenger.of(context).showSnackBar(
                            const SnackBar(content: Text('草稿已复制')),
                          );
                        }
                      },
                      child: const Text('复制草稿'),
                    ),
                ],
              ),
            ],
          ),
        ),
      ),
    ),
  );
}
