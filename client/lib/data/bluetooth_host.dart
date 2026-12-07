import 'dart:convert';

import 'package:flutter/services.dart';

import 'connection_credential.dart';

class BluetoothHost {
  static const _channel = MethodChannel('sumoer/bluetooth_host');
  Map<String, dynamic>? state;
  int? boundPort;
  Future<void> start(int port) async {
    state = await _channel
        .invokeMapMethod<String, dynamic>('start', {'port': port})
        .timeout(const Duration(seconds: 10));
    boundPort = state?['ready'] == true ? port : null;
  }

  Future<void> stop() async {
    try {
      await _channel
          .invokeMethod<void>('stop')
          .timeout(const Duration(seconds: 10));
    } finally {
      state = null;
      boundPort = null;
    }
  }

  Map<String, dynamic> augment(Map<String, dynamic> host) {
    if (state?['ready'] != true) return host;
    final credentials = (host['credentials'] as List? ?? []).map((entry) {
      final value = Map<String, dynamic>.from(entry as Map);
      if (value['kind'] == 'automatic') {
        final raw = value['credential'] as String;
        final parsed = jsonDecode(
          utf8.decode(
            base64Url.decode(
              base64Url.normalize(
                raw.substring(ConnectionCredential.prefix.length),
              ),
            ),
          ),
        ) as Map<String, dynamic>;
        final config = {
          ...parsed,
          'bluetooth': {
            'address': state!['address'],
            'serviceUuid': state!['serviceUuid'],
            'protocolVersion': state!['protocolVersion'],
          },
        };
        value['credential'] =
            ConnectionCredential.prefix +
            base64Url
                .encode(utf8.encode(jsonEncode(config)))
                .replaceAll('=', '');
      }
      return value;
    }).toList();
    return {
      ...host,
      'credentials': credentials,
      'bluetooth': {'ready': true},
    };
  }
}
