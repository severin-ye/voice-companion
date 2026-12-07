import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../app_controller.dart';
import '../data/sumoer_api.dart';

/// An independent draft/save boundary inside the existing connection settings.
class RecoverySettingsCard extends StatefulWidget {
  const RecoverySettingsCard({super.key, required this.model});
  final AppController model;
  @override
  State<RecoverySettingsCard> createState() => _RecoverySettingsCardState();
}

class _RecoverySettingsCardState extends State<RecoverySettingsCard> {
  late final TextEditingController _seconds, _cache;
  bool _saving = false;
  String? _error, _serverError;
  bool _serverSaving = false, _serverLoaded = false;
  SumoerApi? _serverApi;
  static const _serverOptions = <String, (String, int, int, int)>{
    'maxStorageMiB': ('服务器恢复缓存上限（MiB）', 64, 1024, 256),
    'disconnectedGraceSeconds': ('服务器断线保留等待（秒）', 30, 600, 120),
    'maxTaskSeconds': ('单次回答恢复最长等待（秒）', 60, 900, 300),
    'audioRetentionHours': ('已结束通话的回复音频缓存保留（小时）', 1, 168, 168),
  };
  late final Map<String, TextEditingController> _serverFields;
  Future<void> _loadServer() async {
    final api = widget.model.connectedApi;
    if (api == null ||
        widget.model.health?['conversationRecoveryVersion'] != 1 ||
        identical(api, _serverApi)) {
      return;
    }
    _serverApi = api;
    _serverLoaded = false;
    try {
      final data = await api.request('/api/conversation-recovery/settings');
      if (!mounted || !identical(api, widget.model.connectedApi)) return;
      for (final item in _serverFields.entries) {
        item.value.text = '${data[item.key]}';
      }
      setState(() {
        _serverLoaded = true;
        _serverError = null;
      });
    } catch (_) {
      if (mounted) setState(() => _serverError = '服务器恢复设置读取失败，尚未修改任何设置');
    }
  }

  Future<void> _saveServer({bool reset = false}) async {
    final api = _serverApi;
    if (api == null || !identical(api, widget.model.connectedApi)) return;
    final payload = <String, dynamic>{'version': 1};
    for (final item in _serverOptions.entries) {
      final n = reset
          ? item.value.$4
          : int.tryParse(_serverFields[item.key]!.text);
      if (n == null || n < item.value.$2 || n > item.value.$3) {
        setState(
          () => _serverError =
              '${item.value.$1}需为${item.value.$2}–${item.value.$3}',
        );
        return;
      }
      payload[item.key] = n;
    }
    setState(() {
      _serverSaving = true;
      _serverError = null;
    });
    try {
      final data = await api.request(
        '/api/conversation-recovery/settings',
        method: 'PUT',
        body: payload,
      );
      if (!mounted || !identical(api, widget.model.connectedApi)) return;
      for (final item in _serverFields.entries) {
        item.value.text = '${data[item.key]}';
      }
    } catch (_) {
      if (mounted) setState(() => _serverError = '服务器恢复设置保存失败，当前值尚未确认');
    } finally {
      if (mounted) setState(() => _serverSaving = false);
    }
  }

  @override
  void didUpdateWidget(covariant RecoverySettingsCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    _loadServer();
  }

  @override
  void initState() {
    super.initState();
    _seconds = TextEditingController(
      text: '${widget.model.recoveryWindowSeconds}',
    );
    _cache = TextEditingController(text: '${widget.model.recoveryCacheMiB}');
    _serverFields = {
      for (final v in _serverOptions.entries) v.key: TextEditingController(),
    };
    _loadServer();
  }

  @override
  void dispose() {
    _seconds.dispose();
    _cache.dispose();
    for (final c in _serverFields.values) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _save({bool reset = false}) async {
    final seconds = int.tryParse(_seconds.text),
        cache = int.tryParse(_cache.text);
    if (!reset &&
        (seconds == null ||
            seconds < 30 ||
            seconds > 600 ||
            cache == null ||
            cache < 8 ||
            cache > 128)) {
      setState(() => _error = '恢复等待需为30–600秒，缓存需为8–128MiB');
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      if (reset) {
        await widget.model.resetRecoverySettings();
      } else {
        await widget.model.saveRecoverySettings(
          seconds: seconds!,
          cacheMiB: cache!,
        );
      }
      if (!mounted) return;
      _seconds.text = '${widget.model.recoveryWindowSeconds}';
      _cache.text = '${widget.model.recoveryCacheMiB}';
    } catch (_) {
      if (mounted) setState(() => _error = '连接恢复设置未能保存，请稍后重试');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) => Card(
    child: Padding(
      padding: const EdgeInsets.all(18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('连接恢复', style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 8),
          const Text('对话会自动保留并补传，无需手动继续；下面的设置控制等待时间和本机语音缓存。'),
          const SizedBox(height: 14),
          TextField(
            controller: _seconds,
            enabled: !_saving,
            keyboardType: TextInputType.number,
            inputFormatters: [FilteringTextInputFormatter.digitsOnly],
            decoration: const InputDecoration(
              labelText: '自动恢复等待（秒）',
              helperText: '30–600秒；保存后用于后续恢复',
            ),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _cache,
            enabled: !_saving,
            keyboardType: TextInputType.number,
            inputFormatters: [FilteringTextInputFormatter.digitsOnly],
            decoration: const InputDecoration(
              labelText: '待恢复语音容量（MiB）',
              helperText: '有效内容8–128MiB；实际磁盘占用可能接近3倍，下次通话生效',
            ),
          ),
          if (widget.model.health?['conversationRecoveryVersion'] == 1)
            ExpansionTile(
              title: const Text('服务器恢复设置'),
              subtitle: const Text('电脑和手机共用；不删除尚未完成的对话'),
              children: [
                if (!_serverLoaded && _serverError == null)
                  const LinearProgressIndicator(),
                for (final v in _serverOptions.entries)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 8),
                    child: TextField(
                      controller: _serverFields[v.key],
                      enabled: _serverLoaded && !_serverSaving,
                      keyboardType: TextInputType.number,
                      inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                      decoration: InputDecoration(
                        labelText: v.value.$1,
                        helperText: '${v.value.$2}–${v.value.$3}；保存后用于后续恢复任务',
                      ),
                    ),
                  ),
                if (_serverError != null)
                  Text(
                    _serverError!,
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.error,
                    ),
                  ),
                Wrap(
                  spacing: 12,
                  children: [
                    FilledButton(
                      onPressed: _serverLoaded && !_serverSaving
                          ? () => _saveServer()
                          : null,
                      child: const Text('保存服务器本块'),
                    ),
                    TextButton(
                      onPressed: _serverLoaded && !_serverSaving
                          ? () => _saveServer(reset: true)
                          : null,
                      child: const Text('服务器本块恢复默认'),
                    ),
                  ],
                ),
              ],
            ),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Text(
                _error!,
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ),
          const SizedBox(height: 12),
          Wrap(
            spacing: 12,
            runSpacing: 8,
            children: [
              FilledButton(
                onPressed: _saving ? null : () => _save(),
                child: const Text('保存本块'),
              ),
              TextButton(
                onPressed: _saving ? null : () => _save(reset: true),
                child: const Text('本块恢复默认'),
              ),
            ],
          ),
        ],
      ),
    ),
  );
}
