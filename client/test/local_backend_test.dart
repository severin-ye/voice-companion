import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sumoer/data/local_backend.dart';
import 'package:sumoer/product_version.dart';

void main() {
  for (final mismatchedStore in [false, true]) {
    test(
      'attaches only to the durable store identity: mismatch=$mismatchedStore',
      () async {
        if (!Platform.isWindows) return;
        final directory = await Directory.systemTemp.createTemp(
          'sumoer-attach-',
        );
        final identity = sha256
            .convert(
              utf8.encode(
                '${directory.path}/data'.replaceAll('\\', '/').toLowerCase(),
              ),
            )
            .toString()
            .substring(0, 16);
        final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
        const storeId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
        await Directory('${directory.path}/data').create();
        await File('${directory.path}/data/.store-identity.json').writeAsString(
          jsonEncode({
            'schemaVersion': 1,
            'storeId': storeId,
            'dataIdentity': identity,
          }),
        );
        final requests = <String>[];
        final record = <String, dynamic>{
          'serviceUrl': 'http://127.0.0.1:${server.port}',
          'accessToken': 'x' * 36,
          'instanceToken': 'identity',
          'dataIdentity': identity,
          'storeId': storeId,
          'dataRoot': '${directory.path}/data',
        };
        server.listen((request) async {
          requests.add(request.uri.path);
          expect(
            request.headers.value('X-Sumoer-Access'),
            record['accessToken'],
          );
          request.response.headers.contentType = ContentType.json;
          request.response.write(
            jsonEncode({
              'appVersion': productVersion,
              'instanceToken': 'identity',
              'instance': {
                'dataIdentity': identity,
                'storeId': mismatchedStore
                    ? '11111111-2222-4333-8444-555555555555'
                    : storeId,
                'dataRoot': '${directory.path}/data',
              },
            }),
          );
          await request.response.close();
        });
        final backend = LocalBackend();
        try {
          await File('${directory.path}/runtime.json')
              .writeAsString(jsonEncode(record));
          final results = await Future.wait([
            backend.start(['--sumoer-user-data-dir=${directory.path}']),
            backend.start(['--sumoer-user-data-dir=${directory.path}']),
          ]);
          expect(results, mismatchedStore ? [null, null] : [record, record]);
          expect(requests, ['/api/connection']);
          await backend.close();
          expect(server.port, isPositive);
          expect(await File('${directory.path}/runtime.json').exists(), isTrue);
        } finally {
          await backend.close();
          await server.close(force: true);
          await directory.delete(recursive: true);
        }
      },
    );
  }
}
