/// Software-observed device timing only; never substitutes a wall clock.
class PlaybackLatency {
  final _speech = <String, ({int at, int order})>{};
  String? _response;
  int? _anchor;
  int _order = 0, _boundOrder = -1;
  void voice(String utterance, int? monotonicMs) {
    if (monotonicMs == null || monotonicMs < 0) return;
    _speech[utterance] = (
      at: monotonicMs,
      order: _speech[utterance]?.order ?? _order++,
    );
    if (_speech.length > 256) _speech.remove(_speech.keys.first);
  }

  void bind(String utterance, String response) {
    final speech = _speech.remove(utterance);
    if (speech == null || response.isEmpty) {
      _response = null;
      _anchor = null;
      return;
    }
    if (speech.order < _boundOrder) return;
    _boundOrder = speech.order;
    _response = response;
    _anchor = speech.at;
  }

  int? played(String response, int? monotonicMs) {
    if (response != _response || _anchor == null || monotonicMs == null) {
      return null;
    }
    final elapsed = monotonicMs - _anchor!;
    _anchor = null;
    return elapsed < 0 ? null : elapsed;
  }

  void retire(String response) {
    if (response == _response) {
      _response = null;
      _anchor = null;
    }
  }

  void clear() {
    _speech.clear();
    _response = null;
    _anchor = null;
    _order = 0;
    _boundOrder = -1;
  }
}
