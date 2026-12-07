import 'dart:io';

import 'package:flutter/services.dart';
import 'package:sumoer/data/remote_tunnel.dart';

import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/data/lan_tls.dart';
import 'package:sumoer/data/remote_credential.dart';

String credential() =>
    RemoteCredential.prefix +
    base64Url
        .encode(
          utf8.encode(
            jsonEncode({
              'origin': 'https://10.144.144.1:9443',
              'token': 'a' * 40,
              'certificateSha256': 'b' * 64,
              'networkName': 'sumoer-${'c' * 32}',
              'networkSecret': 'd' * 40,
              'peers': RemoteCredential.approvedPeers,
              'lanOrigins': [],
            }),
          ),
        )
        .replaceAll('=', '');

class FailedTunnel extends RemoteTunnel {
  int releases = 0;
  @override
  Future<int> prepare(RemoteCredential credential) async =>
      throw PlatformException(code: 'busy', message: 'secret-must-not-leak');
  @override
  Future<void> release() async {
    releases++;
  }
}

void main() {
  for (final failure in [
    HandshakeException('secret-must-not-leak'),
    const CertificatePinException(),
    const SumoerApiException('secret-must-not-leak', statusCode: 401),
  ]) {
    test(
      'safe category and phase for ${{HandshakeException: 'TLS', CertificatePinException: 'pin'}[failure.runtimeType] ?? 'auth'}',
      () async {
        final model = AppController(
          apiFactory: (uri, token, pin, port) => SumoerApi(
            origin: uri,
            token: token,
            client: MockClient((_) async => throw failure),
          ),
        );
        expect(
          await model.connect('https://example.test', 'secret', persist: false),
          isFalse,
        );
        expect(model.error, contains('服务验证失败'));
        expect(model.error, isNot(contains('secret')));
        expect(
          model.error,
          contains(failure is CertificatePinException ? '证书指纹不符' : failure is HandshakeException ? '握手中断' : '未授权'),
        );
        expect(model.error, isNot(contains('重新复制')));
        model.dispose();
      },
    );
  }
  test('prepare failure does not release current lease or API', () async {
    final tunnel = FailedTunnel();
    final old = SumoerApi(
      origin: Uri.parse('https://old.test'),
      token: 'test',
      client: MockClient((_) async => http.Response('{}', 200)),
    );
    final model = AppController(
      api: old,
      remoteTunnel: tunnel,
      remoteSupported: true,
    )..health = {'ok': true};
    expect(
      await model.connectRemoteCredential(credential(), persist: false),
      isFalse,
    );
    expect(tunnel.releases, 0);
    expect(identical(model.api, old), isTrue);
    expect(model.error, contains('远程组件准备'));
    expect(model.error, isNot(contains('secret')));
    model.dispose();
  });

  test(
    'failed remote candidate preserves authenticated old API and health',
    () async {
      final old = SumoerApi(
        origin: Uri.parse('https://old.test'),
        token: 'test',
        client: MockClient((_) async => http.Response('{"ok":true}', 200)),
      );
      final model = AppController(api: old)
        ..health = {'ok': true, 'dataIdentity': 'old'};
      expect(
        await model.connectRemoteCredential(credential(), persist: false),
        isFalse,
      );
      expect(model.connected, isTrue);
      expect(identical(model.api, old), isTrue);
      expect(await old.connection(), {'ok': true});
      model.dispose();
    },
  );
  test('connecting has its own busy diagnostic', () async {
    final model = AppController()..connecting = true;
    expect(await model.connect('invalid', 'secret', persist: false), isFalse);
    expect(model.error, contains('正在连接'));
    expect(model.error, isNot(contains('通话')));
    model.dispose();
  });
}
