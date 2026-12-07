import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';

import 'call_transport.dart';

class NativeCall extends CallTransport {
  NativeCall({MethodChannel? channel})
    : _channel = channel ?? const MethodChannel('sumoer/call') {
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'event' && !_events.isClosed) {
        final value = call.arguments is String
            ? jsonDecode(call.arguments as String)
            : call.arguments;
        _events.add(Map<String, dynamic>.from(value as Map));
      }
    });
  }
  final MethodChannel _channel;
  final _events = StreamController<Map<String, dynamic>>.broadcast();
  @override
  Stream<Map<String, dynamic>> get events => _events.stream;
  @override
  Future<Map<String, dynamic>> attach() async => Map<String, dynamic>.from(
    await _channel.invokeMapMethod<String, dynamic>('attach') ?? {},
  );
  @override
  Future<void> start(Map<String, dynamic> config) =>
      _channel.invokeMethod('start', config);
  @override
  Future<void> stop({String reason = 'manual'}) =>
      _channel.invokeMethod('stop', {'reason': reason});
  @override
  Future<void> settings(Map<String, dynamic> config) =>
      _channel.invokeMethod('settings', config);
  @override
  Future<void> preview(String kind, double gain) =>
      _channel.invokeMethod('preview', {'kind': kind, 'gain': gain});
  @override
  Future<void> dispose() async {
    // The Android Service owns active calls across Activity/isolate recreation.
    _channel.setMethodCallHandler(null);
    await _events.close();
  }
}
