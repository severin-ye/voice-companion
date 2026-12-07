import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';

import 'connection_credential.dart';

class AutomaticTunnel {
  AutomaticTunnel() {
    if (Platform.isAndroid) _bind();
  }
  bool _bound = false;
  void _bind() {
    if (_bound) return;
    _bound = true;
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'state' && call.arguments is Map) {
        _events.add(Map<String, dynamic>.from(call.arguments));
      }
    });
  }

  static const _channel = MethodChannel('sumoer/connection');
  final _events = StreamController<Map<String, dynamic>>.broadcast();
  Stream<Map<String, dynamic>> get events => _events.stream;
  Future<Map<String, dynamic>> prepare(ConnectionCredential credential) async {
    _bind();
    final state = await _channel
        .invokeMapMethod<String, dynamic>('prepare', credential.nativeConfig)
        .timeout(const Duration(seconds: 50));
    return _checked(state);
  }

  Future<Map<String, dynamic>> snapshot() async {
    _bind();
    return await _channel.invokeMapMethod<String, dynamic>('snapshot') ?? {};
  }

  Future<Map<String, dynamic>> restore() async {
    _bind();
    final state = await _channel
        .invokeMapMethod<String, dynamic>('restore')
        .timeout(const Duration(seconds: 50));
    return _checked(state);
  }

  Map<String, dynamic> _checked(Map<String, dynamic>? state) {
    if (state?['hasPairing'] == true && state?['selected'] != true) {
      return state!;
    }
    final port = state?['localPort'];
    if (port is! int ||
        port < 1 ||
        port > 65535 ||
        state?['deviceKey'] is! String) {
      throw StateError('手机连接准备未完成');
    }
    return state!;
  }

  Future<void> stop() => _channel.invokeMethod<void>('stop');
  Future<void> release() => _channel.invokeMethod<void>('release');
  void dispose() {
    if (_bound) _channel.setMethodCallHandler(null);
    unawaited(_events.close());
  }
}
