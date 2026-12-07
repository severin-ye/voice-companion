import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Uses the current Windows user's DPAPI or the app's Android Keystore key.
/// Preferences only contain encrypted bytes; provider keys stay on the server.
class SecureStore {
  const SecureStore();
  static const _channel = MethodChannel('sumoer/credentials');
  Future<String?> read({required String key}) async {
    final prefs = await SharedPreferences.getInstance();
    final stored = prefs.getString('secure.$key');
    if (stored == null) return null;
    final bytes = await _channel.invokeMethod<Uint8List>('decrypt', {
      'context': key,
      'bytes': base64Decode(stored),
    });
    if (bytes == null) throw StateError('配对凭据无法解密，请重新连接');
    return utf8.decode(bytes);
  }

  Future<void> write({required String key, required String value}) async {
    final bytes = await _channel.invokeMethod<Uint8List>('encrypt', {
      'context': key,
      'bytes': Uint8List.fromList(utf8.encode(value)),
    });
    if (bytes == null) throw StateError('配对凭据无法加密');
    final prefs = await SharedPreferences.getInstance();
    if (!await prefs.setString('secure.$key', base64Encode(bytes))) {
      throw StateError('配对凭据保存失败');
    }
  }
}
