import 'dart:collection';
import 'dart:typed_data';

import 'voice_preferences.dart';

/// 16kHz/512-sample frame clock. Local model evidence, never amplitude alone.
class UtteranceSegmenter {
  // Six 32ms frames: stream while speaking without splitting the onset prefix.
  static const _segmentBytes = 6 * 1024;
  UtteranceSegmenter(
    this.sessionId, {
    required this.onStart,
    required this.onSegment,
    required this.onFinalize,
    this.onLastVoice,
    int initialSequence = 0,
  }) : _sequence = initialSequence;
  final String sessionId;
  final void Function(String) onStart;
  final void Function(String, Uint8List, bool, int) onSegment;
  final void Function(String, int) onFinalize;
  final void Function(String, int?)? onLastVoice;
  int? _lastVoiceMonotonic;
  final _prefix = Queue<Uint8List>();
  final _audio = BytesBuilder(copy: false);
  int _prefixBytes = 0,
      _onset = 0,
      _onsetAt = 0,
      _lastVoice = 0,
      _endedAt = 0,
      _finalizeAt = 0,
      _logicalStart = 0;
  int _sequence;
  bool _speaking = false, _append = false, _grace = false;
  String? _id;
  String _requestedSensitivity = 'sensitive', _activeSensitivity = 'sensitive';
  void setSensitivity(Object? value) {
    _requestedSensitivity = VoicePreferences.sensitivity(value);
  }

  void push(Uint8List pcm, double probability, int now, {int? monotonicMs}) {
    if (pcm.length != 1024) throw ArgumentError('需要 512 个 PCM16 样本');
    // Freeze the policy for a whole logical utterance, including continuation.
    if (_id == null && _onset == 0) _activeSensitivity = _requestedSensitivity;
    final threshold = _activeSensitivity == 'balanced'
        ? .7
        : _activeSensitivity == 'noiseResistant'
        ? .8
        : .6;
    final frames = _activeSensitivity == 'balanced'
        ? 9
        : _activeSensitivity == 'noiseResistant'
        ? 13
        : 6;
    final onsetMs = (frames - 1) * 32;
    final voice = probability.isFinite && probability >= threshold;
    if (!_speaking) {
      if (voice) {
        if (_onset++ == 0) _onsetAt = now;
      } else {
        _onset = 0;
        _onsetAt = 0;
      }
      if (_onset >= frames && now - _onsetAt >= onsetMs) {
        _speaking = true;
        _lastVoice = now;
        _finalizeAt = 0;
        _grace = false;
        if (_id == null) {
          _id = '$sessionId:${++_sequence}';
          _logicalStart = now;
        }
        onStart(_id!);
        while (_prefix.isNotEmpty) {
          _audio.add(_prefix.removeFirst());
        }
        _prefixBytes = 0;
      } else {
        _prefix.add(Uint8List.fromList(pcm));
        _prefixBytes += pcm.length;
        while (_prefixBytes > 16000) {
          final first = _prefix.removeFirst();
          final drop = (_prefixBytes - 16000).clamp(0, first.length);
          _prefixBytes -= drop;
          if (drop < first.length) {
            _prefix.addFirst(Uint8List.sublistView(first, drop));
          }
        }
        tick(now);
        return;
      }
    }
    _audio.add(Uint8List.fromList(pcm));
    if (voice) {
      _lastVoice = now;
      _lastVoiceMonotonic = monotonicMs;
    }
    _endedAt = now;
    if (_audio.length >= _segmentBytes) _emit();
    if (now - _logicalStart >= 120000) {
      _emit();
      _finish();
      _speaking = false;
      _onset = 0;
      return;
    }
    if (now - _lastVoice >= 700) {
      _emit();
      _speaking = false;
      _onset = 0;
      _onsetAt = 0;
      _finalizeAt = now + 500;
      _grace = false;
    }
  }

  void tick(int now) {
    if (_id == null || _speaking || _finalizeAt == 0 || now < _finalizeAt) {
      return;
    }
    if (_onset > 0 && !_grace) {
      _grace = true;
      _finalizeAt =
          now +
          (_activeSensitivity == 'noiseResistant'
              ? 416
              : _activeSensitivity == 'balanced'
              ? 288
              : 192);
      return;
    }
    _finish();
  }

  void _emit() {
    if (_audio.isEmpty) return;
    onLastVoice?.call(_id!, _lastVoiceMonotonic);
    onSegment(_id!, _audio.takeBytes(), _append, _endedAt.clamp(1, 1 << 52));
    _append = true;
  }

  void _finish() {
    if (_id != null && _append) onFinalize(_id!, _endedAt.clamp(1, 1 << 52));
    _id = null;
    _append = false;
    _finalizeAt = 0;
    _grace = false;
  }

  void suspend() {
    if (_id != null) {
      _emit();
      _finish();
    }
    clear();
  }

  void clear() {
    _prefix.clear();
    _prefixBytes = 0;
    _audio.clear();
    _id = null;
    _onset = 0;
    _speaking = false;
    _append = false;
    _finalizeAt = 0;
    _grace = false;
    _onsetAt = 0;
  }
}
