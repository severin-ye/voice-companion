import 'package:flutter/material.dart';

import '../data/sumoer_api.dart';

/// Edits the selected service, never device-local provider credentials.
class SpeechSettingsCard extends StatefulWidget {
  const SpeechSettingsCard({
    super.key,
    required this.api,
    this.callActive = false,
  });
  final SumoerApi api;
  final bool callActive;
  @override
  State<SpeechSettingsCard> createState() => _SpeechSettingsCardState();
}

class _SpeechSettingsCardState extends State<SpeechSettingsCard> {
  final _speaker = TextEditingController();
  Map<String, dynamic>? _saved;
  String? _provider, _error, _message;
  bool _busy = true, _conflict = false;
  int _generation = 0;

  List<Map<String, dynamic>> get _providers =>
      (_saved?['providers'] as List? ?? []).cast<Map<String, dynamic>>();
  Map<String, dynamic>? get _selected {
    for (final provider in _providers) {
      if (provider['id'] == _provider) return provider;
    }
    return null;
  }

  bool get _callActive =>
      widget.callActive || (_saved?['activeCalls'] as int? ?? 0) > 0;
  bool get _editable => !_busy && !_callActive;
  bool get _dirty =>
      _saved != null &&
      (_provider != _saved!['provider'] || _speaker.text != _saved!['speaker']);
  bool get _validId =>
      RegExp(r'^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$').hasMatch(_speaker.text);

  @override
  void initState() {
    super.initState();
    _speaker.addListener(_changed);
    _load();
  }

  @override
  void didUpdateWidget(covariant SpeechSettingsCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.api, widget.api)) {
      _saved = null;
      _provider = null;
      _load();
    }
  }

  void _changed() {
    if (mounted) setState(() => _message = null);
  }

  @override
  void dispose() {
    _generation++;
    _speaker.removeListener(_changed);
    _speaker.dispose();
    super.dispose();
  }

  Map<String, dynamic> _snapshot(Map<String, dynamic> value) {
    if (value['schemaVersion'] != 1 ||
        value['revision'] is! String ||
        value['speaker'] is! String ||
        value['model'] is! String ||
        value['activeCalls'] is! int ||
        value['providers'] is! List) {
      throw const FormatException('Invalid speech settings');
    }
    final providers = (value['providers'] as List).cast<Map<String, dynamic>>();
    for (final provider in providers) {
      if (provider['id'] is! String ||
          provider['label'] is! String ||
          provider['configured'] is! bool ||
          provider['speaker'] is! String ||
          provider['model'] is! String ||
          provider['voices'] is! List) {
        throw const FormatException('Invalid provider');
      }
      for (final voice in provider['voices'] as List) {
        if (voice is! Map ||
            voice['id'] is! String ||
            voice['name'] is! String) {
          throw const FormatException('Invalid voice');
        }
      }
    }
    if (!providers.any((provider) => provider['id'] == value['provider'])) {
      throw const FormatException('Unknown provider');
    }
    return value;
  }

  void _adopt(Map<String, dynamic> value) {
    _saved = value;
    _provider = value['provider'] as String;
    _speaker.text = value['speaker'] as String;
    _conflict = false;
  }

  String _explain(Object error) {
    final status = error is SumoerApiException ? error.statusCode : null;
    if (status == 401 || status == 403) return '当前连接没有设置权限，请检查服务连接。';
    if (status == 404 || status == 405) return '当前服务尚不支持语音切换，请先更新服务端。';
    if (status == 409) return '有活动通话或另一端已修改设置。请结束通话后刷新，再保存；当前草稿已保留。';
    if (status == 400 || status == 422) return '未保存，请检查提供方和音色 ID。';
    if (status == 503) return '语音设置暂不可用：所选服务可能未配置，或设置暂时无法读写。请刷新核对。';
    return '暂时无法确认服务端状态，当前草稿已保留。请检查连接后刷新核对。';
  }

  Future<void> _load() async {
    final generation = ++_generation, service = widget.api;
    setState(() {
      _busy = true;
      _error = null;
      _message = null;
    });
    try {
      final value = _snapshot(await service.request('/api/speech-settings'));
      if (!mounted ||
          generation != _generation ||
          !identical(service, widget.api)) {
        return;
      }
      _adopt(value);
    } catch (error) {
      if (mounted && generation == _generation) _error = _explain(error);
    } finally {
      if (mounted && generation == _generation) setState(() => _busy = false);
    }
  }

  Future<void> _save() async {
    if (!_editable ||
        !_dirty ||
        !_validId ||
        _conflict ||
        _selected?['configured'] != true) {
      return;
    }
    final generation = ++_generation, service = widget.api;
    final provider = _provider, speaker = _speaker.text;
    final body = {
      'revision': _saved!['revision'],
      'provider': provider,
      'speaker': speaker,
    };
    setState(() {
      _busy = true;
      _error = null;
      _message = null;
    });
    try {
      final value = _snapshot(
        await service.request(
          '/api/speech-settings',
          method: 'PUT',
          body: body,
        ),
      );
      if (!mounted ||
          generation != _generation ||
          !identical(service, widget.api)) {
        return;
      }
      if (value['provider'] != provider || value['speaker'] != speaker) {
        throw const FormatException('Unconfirmed selection');
      }
      _adopt(value);
      _message = '语音设置已保存，所有设备共用。';
    } catch (error) {
      if (mounted && generation == _generation) {
        _error = _explain(error);
        _conflict = error is SumoerApiException && error.statusCode == 409;
      }
    } finally {
      if (mounted && generation == _generation) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final selected = _selected;
    final voices = (selected?['voices'] as List? ?? [])
        .cast<Map<String, dynamic>>();
    final preset = voices.any((voice) => voice['id'] == _speaker.text)
        ? _speaker.text
        : null;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(18),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('语音合成', style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 8),
            const Text('电脑和手机共用服务器设置。保存后对所有设备生效，语音音量仍保存在当前设备。'),
            if (_busy)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 12),
                child: LinearProgressIndicator(),
              ),
            if (_saved != null) ...[
              const SizedBox(height: 16),
              InputDecorator(
                decoration: const InputDecoration(labelText: 'TTS 提供方'),
                child: DropdownButtonHideUnderline(
                  child: DropdownButton<String>(
                    key: const Key('tts-provider'),
                    value: _provider,
                    isExpanded: true,
                    items: [
                      for (final provider in _providers)
                        DropdownMenuItem<String>(
                          value: provider['id'] as String,
                          enabled: provider['configured'] == true,
                          child: Text(
                            '${provider['label']}${provider['configured'] == true ? '' : '（服务端未配置）'}',
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                    ],
                    onChanged: !_editable
                        ? null
                        : (value) {
                            if (value == null) return;
                            setState(() {
                              _provider = value;
                              _speaker.text = _selected!['speaker'] as String;
                              _message = null;
                            });
                          },
                  ),
                ),
              ),
              const SizedBox(height: 16),
              InputDecorator(
                decoration: const InputDecoration(labelText: '常用音色'),
                child: DropdownButtonHideUnderline(
                  child: DropdownButton<String>(
                    key: const Key('tts-voice-preset'),
                    value: preset,
                    hint: const Text('自定义音色 ID'),
                    isExpanded: true,
                    items: [
                      for (final voice in voices)
                        DropdownMenuItem<String>(
                          value: voice['id'] as String,
                          child: Text(
                            voice['name'] as String,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                    ],
                    onChanged: !_editable
                        ? null
                        : (value) {
                            if (value != null) {
                              setState(() => _speaker.text = value);
                            }
                          },
                  ),
                ),
              ),
              const SizedBox(height: 12),
              TextField(
                key: const Key('tts-speaker-id'),
                controller: _speaker,
                enabled: _editable,
                maxLength: 200,
                autocorrect: false,
                enableSuggestions: false,
                decoration: InputDecoration(
                  labelText: '音色 ID',
                  helperText: '可填写已在所选服务开通的音色 ID。',
                  counterText: '',
                  errorText: _speaker.text.isNotEmpty && !_validId
                      ? '仅支持字母、数字、下划线、点、冒号和短横线。'
                      : null,
                ),
              ),
              const SizedBox(height: 8),
              Text(
                '服务端模型：${selected?['model'] ?? ''}',
                style: Theme.of(context).textTheme.bodySmall,
              ),
              if (_callActive)
                const Padding(
                  padding: EdgeInsets.only(top: 8),
                  child: Text('请结束通话后再切换 TTS 或音色。'),
                ),
            ],
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Semantics(
                  liveRegion: true,
                  child: Text(
                    _error!,
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.error,
                    ),
                  ),
                ),
              ),
            if (_message != null)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Semantics(liveRegion: true, child: Text(_message!)),
              ),
            const SizedBox(height: 14),
            Wrap(
              spacing: 12,
              runSpacing: 8,
              children: [
                if (_saved != null)
                  FilledButton(
                    key: const Key('tts-save'),
                    onPressed:
                        _editable &&
                            _dirty &&
                            _validId &&
                            !_conflict &&
                            selected?['configured'] == true
                        ? _save
                        : null,
                    child: const Text('保存语音设置'),
                  ),
                OutlinedButton.icon(
                  key: const Key('tts-refresh'),
                  onPressed: _busy ? null : _load,
                  icon: const Icon(Icons.refresh),
                  label: const Text('刷新'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
