import 'package:flutter/services.dart';
import 'remote_credential.dart';

class RemoteTunnel {
  static const _channel = MethodChannel('sumoer/remote');
  Future<int> prepare(RemoteCredential credential) async {
    final state = await _channel.invokeMapMethod<String, dynamic>('prepare', credential.nativeConfig).timeout(const Duration(seconds: 20));
    final port = state?['localPort'];
    if (port is! int || port < 1 || port > 65535) throw StateError('远程连接核心未能启动，请检查组件后重试');
    return port;
  }
  Future<void> release() async { await _channel.invokeMethod<void>('release'); }
}
