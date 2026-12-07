import 'dart:convert';

import 'lan_credential.dart';
import 'remote_credential.dart';

/// A stable application identity; route addresses may change independently.
class ConnectionCredential {
  ConnectionCredential._(this.nativeConfig);
  static const prefix = 'sumoer-connect-v1:';
  final Map<String, dynamic> nativeConfig;
  Uri get origin => Uri.parse(nativeConfig['origin'] as String);
  String get token => nativeConfig['token'] as String;
  String get certificateSha256 => nativeConfig['certificateSha256'] as String;
  static ConnectionCredential parse(String raw) {
    try {
      if (!raw.startsWith(prefix) || raw.length > 12000) {
        throw const FormatException();
      }
      final body = raw.substring(prefix.length);
      if (!RegExp(r'^[A-Za-z0-9_-]+$').hasMatch(body)) {
        throw const FormatException();
      }
      final data = jsonDecode(
        utf8.decode(base64Url.decode(base64Url.normalize(body))),
      );
      if (data is! Map<String, dynamic> ||
          data.keys.any(
            (k) => !const [
              'origin',
              'token',
              'certificateSha256',
              'lanOrigins',
              'bluetooth',
              'remote',
            ].contains(k),
          )) {
        throw const FormatException();
      }
      if (data['origin'] != 'https://10.144.144.1:8443' ||
          data['token'] is! String ||
          !RegExp(r'^[A-Za-z0-9_-]{43}$').hasMatch(data['token']) ||
          data['certificateSha256'] is! String ||
          !validCertificatePin(data['certificateSha256'])) {
        throw const FormatException();
      }
      if (data['lanOrigins'] is! List ||
          (data['lanOrigins'] as List).length > 16) {
        throw const FormatException();
      }
      for (final address in data['lanOrigins']) {
        if (address is! String ||
            !RegExp(r'^https://[0-9.]+:[0-9]{1,5}$').hasMatch(address)) {
          throw const FormatException();
        }
        final uri = validateLanOrigin(Uri.parse(address));
        if (uri.host == '10.144.144.1') throw const FormatException();
      }
      final bluetooth = data['bluetooth'];
      if (bluetooth != null &&
          (bluetooth is! Map ||
              bluetooth.length != 3 ||
              bluetooth['address'] is! String ||
              !RegExp(r'^(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$')
                  .hasMatch(bluetooth['address']) ||
              bluetooth['serviceUuid'] !=
                  'f67a5b3e-8a66-4d8f-9f1b-1fe3256983a1' ||
              bluetooth['protocolVersion'] != 1)) {
        throw const FormatException();
      }
      final remote = data['remote'];
      if (remote != null) {
        if (remote is! Map || remote.length != 4) throw const FormatException();
        RemoteCredential.parse(
          RemoteCredential.prefix +
              base64Url
                  .encode(
                    utf8.encode(
                      jsonEncode({
                        ...remote,
                        'token': data['token'],
                        'certificateSha256': data['certificateSha256'],
                        'lanOrigins': <String>[],
                      }),
                    ),
                  )
                  .replaceAll('=', ''),
        );
      }
      if ((data['lanOrigins'] as List).isEmpty &&
          bluetooth == null &&
          remote == null) {
        throw const FormatException();
      }
      return ConnectionCredential._(data);
    } catch (_) {
      throw const FormatException('自动连接凭证无效，请从电脑复制完整凭证');
    }
  }
}
