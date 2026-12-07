import 'dart:convert';
import 'dart:io';

/// Explicit local pairing; never accepts provider keys or credentials in URLs.
class LanCredential {
  const LanCredential._(this.origin, this.token, this.certificateSha256);
  final Uri origin;
  final String token;
  final String certificateSha256;
  static const prefix = 'sumoer-lan-v1:';

  static LanCredential parse(String value) {
    try {
      if (value.length > 4096 || !value.startsWith(prefix)) {
        throw const FormatException();
      }
      final encoded = value.substring(prefix.length);
      if (!RegExp(r'^[A-Za-z0-9_-]+={0,2}$').hasMatch(encoded)) {
        throw const FormatException();
      }
      final data = jsonDecode(
        utf8.decode(base64Url.decode(base64Url.normalize(encoded))),
      );
      if (data is! Map<String, dynamic> ||
          data.length != 3 ||
          data['origin'] is! String ||
          data['token'] is! String ||
          data['certificateSha256'] is! String) {
        throw const FormatException();
      }
      final source = data['origin'] as String;
      if (!RegExp(r'^https://(?:[0-9.]+|\[[0-9a-fA-F:]+\]):[0-9]{1,5}/?$')
          .hasMatch(source)) {
        throw const FormatException();
      }
      final origin = validateLanOrigin(Uri.parse(source));
      final token = data['token'] as String;
      final pin = data['certificateSha256'] as String;
      if (!RegExp(r'^[A-Za-z0-9_-]{32,512}$').hasMatch(token) ||
          !validCertificatePin(pin)) {
        throw const FormatException();
      }
      return LanCredential._(origin, token, pin);
    } catch (_) {
      throw const FormatException('局域网配对信息无效，请从电脑重新复制');
    }
  }
}

bool validCertificatePin(String pin) => RegExp(r'^[0-9a-f]{64}$').hasMatch(pin);

Uri validateLanOrigin(Uri uri) {
  final ip = InternetAddress.tryParse(uri.host);
  final bytes = ip?.rawAddress;
  final privateIp =
      bytes != null &&
      (bytes.length == 4
          ? bytes[0] == 10 ||
                (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31) ||
                (bytes[0] == 192 && bytes[1] == 168)
          : bytes.length == 16 && (bytes[0] & 0xfe) == 0xfc);
  if (uri.scheme != 'https' ||
      !uri.hasAuthority ||
      !privateIp ||
      uri.port < 1 ||
      uri.port > 65535 ||
      uri.userInfo.isNotEmpty ||
      uri.hasQuery ||
      uri.hasFragment ||
      (uri.path.isNotEmpty && uri.path != '/')) {
    throw ArgumentError('局域网服务须为带端口的私有 IP HTTPS 地址');
  }
  return uri.replace(path: '');
}
