import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;
import 'package:http/io_client.dart';

import 'lan_credential.dart';

/// Evidence of an actually rejected DER pin, distinct from an interrupted TLS handshake.
class CertificatePinException extends HandshakeException {
  const CertificatePinException() : super('电脑证书指纹不符，未降低安全校验');
}

/// Each paired endpoint gets an isolated context with no CA roots. Therefore
/// even a normally trusted CA certificate must pass the exact DER pin check.
http.Client createLanPinnedClient(Uri origin, String pin, {int? tunnelPort}) {
  final bound = validateLanOrigin(origin);
  if (!validCertificatePin(pin)) throw ArgumentError('无效的证书指纹');
  final io = HttpClient(context: SecurityContext(withTrustedRoots: false));
  var rejectedPins = 0;
  if (tunnelPort != null) {
    if (bound.host != '10.144.144.1' || tunnelPort < 1 || tunnelPort > 65535) {
      io.close(force: true);
      throw ArgumentError('应用内隧道只能连接已配对的电脑服务');
    }
    io.connectionFactory = (uri, proxyHost, proxyPort) async {
      if (proxyHost != null || uri.scheme != bound.scheme || uri.host != bound.host || uri.port != bound.port) throw ArgumentError('隧道目标与配对服务不一致');
      final task = await Socket.startConnect(InternetAddress.loopbackIPv4, tunnelPort);
      Socket? connected;
      // A custom HttpClient factory owns TLS too; keep encryption end-to-end.
      var rejected = false;
      final secure = task.socket.then((socket) {
        connected = socket;
        return SecureSocket.secure(socket, host: bound.host,
          context: SecurityContext(withTrustedRoots: false),
          onBadCertificate: (cert) {
            final accepted = sha256.convert(cert.der).toString() == pin;
            rejected = !accepted;
            return accepted;
          });
      }).catchError((Object error, StackTrace stack) {
        if (rejected) throw const CertificatePinException();
        Error.throwWithStackTrace(error, stack);
      });
      return ConnectionTask.fromSocket(secure, () { task.cancel(); connected?.destroy(); });
    };
  }
  io.badCertificateCallback = (certificate, host, port) {
    final accepted = host == bound.host &&
      port == bound.port &&
      sha256.convert(certificate.der).toString() == pin;
    if (!accepted) rejectedPins++;
    return accepted;
  };
  return _BoundClient(IOClient(io), bound, () => rejectedPins);
}

class _BoundClient extends http.BaseClient {
  _BoundClient(this._inner, this._origin, this._rejectedPins);
  final http.Client _inner;
  final Uri _origin;
  final int Function() _rejectedPins;
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    if (request.url.scheme != 'https' ||
        request.url.host != _origin.host ||
        request.url.port != _origin.port ||
        request.url.userInfo.isNotEmpty ||
        request.followRedirects) {
      throw ArgumentError('配对连接仅限指定的局域网服务');
    }
    final before = _rejectedPins();
    return _inner.send(request).catchError((Object error, StackTrace stack) {
      if (_rejectedPins() != before) throw const CertificatePinException();
      Error.throwWithStackTrace(error, stack);
    });
  }

  @override
  void close() => _inner.close();
}
