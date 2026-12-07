/// Rejects late startup/close callbacks and handles each connection close once.
class ConnectionEpoch<T extends Object> {
  T? _current;
  int _epoch = 0;

  int adopt(T value) {
    _current = value;
    return ++_epoch;
  }

  bool matches(T value, int epoch) =>
      identical(_current, value) && epoch == _epoch;

  bool disconnect(T value, int epoch) {
    if (!matches(value, epoch)) return false;
    invalidate();
    return true;
  }

  void invalidate() {
    _current = null;
    ++_epoch;
  }
}
