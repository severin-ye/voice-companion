import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/io_client.dart';
import 'package:sumoer/data/lan_credential.dart';
import 'package:sumoer/data/lan_tls.dart';
import 'package:sumoer/data/sumoer_api.dart';

String bundle(Map<String, dynamic> data) =>
    '${LanCredential.prefix}${base64Url.encode(utf8.encode(jsonEncode(data))).replaceAll('=', '')}';

void main() {
  final data = <String, dynamic>{
    'origin': 'https://192.168.1.5:8443',
    'token': 'a' * 43,
    'certificateSha256': 'b' * 64,
  };
  test('explicit credential parses only the three bounded typed fields', () {
    final parsed = LanCredential.parse(bundle(data));
    expect(parsed.origin.toString(), data['origin']);
    expect(
      LanCredential.parse(
        bundle({...data, 'origin': 'https://192.168.1.5:443'}),
      ).origin.port,
      443,
    );
    expect(parsed.token, data['token']);
    expect(parsed.certificateSha256, data['certificateSha256']);
    for (final invalid in [
      '',
      'https://192.168.1.5:8443#access=${'a' * 43}',
      '${LanCredential.prefix}${'a' * 4096}',
      '${LanCredential.prefix}%%%',
    ]) {
      expect(() => LanCredential.parse(invalid), throwsFormatException);
    }
    for (final patch in <Map<String, dynamic>>[
      {'origin': 'http://192.168.1.5:8443'},
      {'origin': 'https://127.0.0.1:8443'},
      {'origin': 'https://8.8.8.8:8443'},
      {'origin': 'https://example.com:8443'},
      {'origin': 'https://192.168.1.5:0'},
      {'origin': 'https://192.168.1.5'},
      {'origin': 'https://192.168.1.5:8443/a/..'},
      {'origin': 'https://192.168.1.5:8443?access=secret'},
      {'origin': 'https://user@192.168.1.5:8443'},
      {'origin': 'https://192.168.1.5:8443/api'},
      {'token': 'sk-provider-key'},
      {'token': 42},
      {'certificateSha256': 'B' * 64},
      {'certificateSha256': null},
      {'apiKey': 'secret'},
    ]) {
      expect(
        () => LanCredential.parse(bundle({...data, ...patch})),
        throwsFormatException,
      );
    }
  });
  test('pin cannot bypass TLS through an injected client', () {
    final injected = IOClient();
    try {
      expect(
        () => SumoerApi(
          origin: Uri.parse(data['origin']),
          token: data['token'],
          certificateSha256: data['certificateSha256'],
          client: injected,
        ),
        throwsArgumentError,
      );
    } finally {
      injected.close();
    }
  });
  test('isolated TLS accepts exact DER, rejects mismatch and keeps system TLS strict', () async {
    // Test-only key, never used by the application or production service.
    final certPem = File('test/fixtures/lan-test-cert.pem').readAsStringSync();
    final der = base64.decode(
      certPem.replaceAll(RegExp(r'-----[^-]+-----|\s'), ''),
    );
    final context = SecurityContext()
      ..useCertificateChain('test/fixtures/lan-test-cert.pem')
      ..usePrivateKey('test/fixtures/lan-test-key.pem');
    final addresses =
        (await NetworkInterface.list(type: InternetAddressType.IPv4))
            .expand((item) => item.addresses)
            .where((ip) {
              try {
                validateLanOrigin(Uri.parse('https://${ip.address}:8443'));
                return true;
              } catch (_) {
                return false;
              }
            })
            .toList();
    expect(
      addresses,
      isNotEmpty,
      reason: 'This transport test needs a private LAN adapter',
    );
    final server = await HttpServer.bindSecure(
      InternetAddress.anyIPv4,
      0,
      context,
    );
    server.listen((request) {
      if (request.uri.path == '/api/health') {
        request.response.write('{"ok":true}');
      } else if (request.uri.path == '/api/chat/stream') {
        request.response.write('{"type":"done"}\n');
      } else {
        request.response.write('paired');
      }
      request.response.close();
    });
    final origin = Uri.parse(
      'https://${addresses.first.address}:${server.port}',
    );
    final pinned = createLanPinnedClient(
      origin,
      sha256.convert(der).toString(),
    );
    final api = SumoerApi(
      origin: origin,
      token: 'a' * 43,
      certificateSha256: sha256.convert(der).toString(),
    );
    final wrong = createLanPinnedClient(origin, '0' * 64);
    final strict = IOClient();
    http.Request request(Uri uri) =>
        http.Request('GET', uri)..followRedirects = false;
    try {
      expect(
        (await http.Response.fromStream(await pinned.send(request(origin))))
            .body,
        'paired',
      );
      expect((await api.health())['ok'], true);
      expect((await api.chatStream({}).toList()).single['type'], 'done');
      await expectLater(wrong.send(request(origin)), throwsA(isA<CertificatePinException>()));
      await expectLater(
        strict.send(request(origin)),
        throwsA(isA<Exception>()),
      );
      expect(
        () => pinned.send(
          request(Uri.parse('https://10.254.254.254:${server.port}')),
        ),
        throwsArgumentError,
      );
      expect(
        () => pinned.send(request(origin.replace(port: server.port + 1))),
        throwsArgumentError,
      );
      expect(
        () => pinned.send(http.Request('GET', origin)),
        throwsArgumentError,
      );
    } finally {
      api.close();
      pinned.close();
      wrong.close();
      strict.close();
      await server.close(force: true);
    }
  });
}
