import 'dart:convert';
import 'dart:io';
import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/data/remote_credential.dart';
import 'package:sumoer/data/sumoer_api.dart';

void main() {
  final data = <String, dynamic>{
    'origin': 'https://10.144.144.1:8443', 'networkName': 'sumoer-${'a' * 32}',
    'networkSecret': 's' * 43, 'token': 't' * 43, 'certificateSha256': 'b' * 64,
    'peers': ['tcp://public.easytier.cn:11010'], 'lanOrigins': ['https://192.168.1.8:8443'],
  };
  String bundle(Map<String, dynamic> value) => '${RemoteCredential.prefix}${base64Url.encode(utf8.encode(jsonEncode(value))).replaceAll('=', '')}';
  test('remote pairing binds a single virtual service and approved bootstrap nodes', () {
    final parsed = RemoteCredential.parse(bundle(data));
    expect(parsed.origin.host, '10.144.144.1');
    expect(parsed.nativeConfig['networkSecret'], data['networkSecret']);
    expect(parsed.nativeConfig.containsKey('token'), isFalse);
    for (final patch in <Map<String, dynamic>>[
      {'origin': 'https://8.8.8.8:8443'}, {'origin': 'https://10.144.144.1:8443/path'},
      {'networkName': 'bad\n[flags]'}, {'networkSecret': 'bad\nno_tun=false'},
      {'peers': ['tcp://elsewhere.invalid:80']}, {'peers': ['http://public.easytier.cn:11010']},
      {'peers': ['tcp://public.easytier.cn:11010', 'tcp://public.easytier.cn:11010']},
      {'lanOrigins': ['https://192.168.1.8:9999']}, {'apiKey': 'not allowed'},
    ]) { expect(() => RemoteCredential.parse(bundle({...data, ...patch})), throwsFormatException); }
  });
  test('loopback tunnel preserves virtual Host and certificate binding for API and chat', () async {
    final cert = File('test/fixtures/lan-test-cert.pem').readAsStringSync();
    final pin = sha256.convert(base64.decode(cert.replaceAll(RegExp(r'-----[^-]+-----|\s'), ''))).toString();
    final context = SecurityContext()..useCertificateChain('test/fixtures/lan-test-cert.pem')..usePrivateKey('test/fixtures/lan-test-key.pem');
    final server = await HttpServer.bindSecure(InternetAddress.loopbackIPv4, 0, context);
    final hosts = <String>[];
    server.listen((request) {
      hosts.add(request.headers.value('host') ?? '');
      request.response.write(request.uri.path == '/api/chat/stream' ? '{"type":"done","text":"OK"}\n' : '{"ok":true}');
      request.response.close();
    });
    final api = SumoerApi(origin: Uri.parse('https://10.144.144.1:8443'), token: 'test', certificateSha256: pin, tunnelPort: server.port);
    try {
      expect((await api.health())['ok'], isTrue);
      expect((await api.chatStream({'text': 'test'}).toList()).single['text'], 'OK');
      expect(hosts, ['10.144.144.1:8443', '10.144.144.1:8443']);
      final wrongPin = SumoerApi(origin: Uri.parse('https://10.144.144.1:8443'), token: 'test', certificateSha256: '0' * 64, tunnelPort: server.port);
      try { await expectLater(wrongPin.health(), throwsA(isA<HandshakeException>())); }
      finally { wrongPin.close(); }
      expect(() => SumoerApi(origin: Uri.parse('https://192.168.1.5:8443'), token: 'test', certificateSha256: pin, tunnelPort: server.port), throwsArgumentError);
    } finally { api.close(); await server.close(force: true); }
  });
}
