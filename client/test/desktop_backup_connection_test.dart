import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/memory_backup.dart';
import 'package:sumoer/data/sumoer_api.dart';

class FakeBackup extends MemoryBackupService {
  FakeBackup({
    required super.userDataRoot,
    required super.transport,
    required this.changed,
  }) : super(onStatus: changed);
  final void Function(MemoryBackupStatus) changed;
  int starts = 0, stops = 0;
  @override
  void start({
    required String expectedStoreId,
    required String expectedDataIdentity,
  }) {
    starts++;
  }

  @override
  void dispose() {
    stops++;
  }
}

class NoDownload implements MemoryBackupTransport {
  @override
  void cancel() {}
  @override
  Future<Map<String, dynamic>> fetchRevision() async => {};
  @override
  Stream<List<int>> downloadSnapshot() => const Stream.empty();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('only successful server switches replace preservation and stale callbacks cannot win', () async {
    SharedPreferences.setMockInitialValues({});
    final workers = <FakeBackup>[];
    final root = await Directory.systemTemp.createTemp(
      'sumoer-backup-controller-',
    );
    final model = AppController(
      memoryBackupFactory: (directory, transport, changed) {
        final worker = FakeBackup(
          userDataRoot: root,
          transport: NoDownload(),
          changed: changed,
        );
        workers.add(worker);
        return worker;
      },
      apiFactory: (uri, token, pin, port) => SumoerApi(
        origin: uri,
        token: token,
        allowLoopbackHttp: true,
        client: MockClient(
          (request) async => http.Response(
            jsonEncode(
              request.url.path == '/api/connection'
                  ? {
                      'ok': true,
                      'dataIdentity': '0123456789abcdef',
                      'instance': {
                        'mode': request.url.host == 'local.test'
                            ? 'desktop'
                            : 'server',
                        'storeId': '12345678-1234-1234-1234-123456789abc',
                        'dataIdentity': '0123456789abcdef',
                      },
                    }
                  : {'turns': [], 'memories': [], 'dreams': []},
            ),
            uri.host == 'failed.test' ? 503 : 200,
          ),
        ),
      ),
    );
    try {
      expect(
        await model.connect('https://first.test', 'private', persist: false),
        isTrue,
      );
      expect(workers.single.starts, 1);
      expect(
        await model.connect('https://failed.test', 'private', persist: false),
        isFalse,
      );
      expect(workers.single.stops, 0);
      expect(
        await model.connect('https://second.test', 'private', persist: false),
        isTrue,
      );
      expect(workers.first.stops, 1);
      workers.first.changed(
        const MemoryBackupStatus(errorCode: 'stale_callback'),
      );
      expect(model.memoryBackupStatus.errorCode, isNot('stale_callback'));
      expect(
        await model.connect('https://local.test', 'private', persist: false),
        isTrue,
      );
      expect(workers.last.stops, 1);
    } finally {
      model.dispose();
      await root.delete(recursive: true);
    }
  });
}
