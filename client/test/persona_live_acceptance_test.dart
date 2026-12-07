import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/memory_backup.dart';
import 'package:sumoer/data/sumoer_api.dart';

// Opt-in read-only acceptance. User data stays in an ignored task directory.
class _ReadOnlyApi extends SumoerApi {
  _ReadOnlyApi({required super.origin, required super.token});
  @override
  Future<Map<String, dynamic>> request(
    String path, {
    String method = 'GET',
    Map<String, dynamic>? body,
  }) {
    if (method != 'GET') {
      throw StateError('Read-only acceptance forbids writes');
    }
    return super.request(path, method: method, body: body);
  }
}

class _UnavailableBackup extends MemoryBackupService {
  _UnavailableBackup(Directory root, MemoryBackupTransport transport)
    : super(userDataRoot: root, transport: transport);
  @override
  void start({
    required String expectedStoreId,
    required String expectedDataIdentity,
  }) {}
  @override
  Future<void> syncNow() async {}
  @override
  Future<MemoryBackupGeneration?> listLatest() async => null;
  @override
  void dispose() {}
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final connectionPath = Platform.environment['SUMOER_PERSONA_CONNECTION_FILE'];
  final rootPath = Platform.environment['SUMOER_PERSONA_ACCEPTANCE_ROOT'];
  test(
    'real HTTPS persona stays current over a preserved stale desktop view',
    () async {
      HttpOverrides.global = null;
      SharedPreferences.setMockInitialValues({});
      final connection =
          jsonDecode(await File(connectionPath!).readAsString()) as Map;
      final api = _ReadOnlyApi(
        origin: Uri.parse(connection['origin']),
        token: connection['token'],
      );
      final before = await api.persona();
      final ownerBefore = await api.request('/api/owner-prompt');
      final root = Directory(rootPath!);
      final controller = AppController(
        apiFactory: (origin, token, pin, port) =>
            _ReadOnlyApi(origin: origin, token: token),
        memoryBackupFactory: (_, transport, onStatus) =>
            _UnavailableBackup(root, transport),
      );
      try {
        expect(
          await controller.connect(
            connection['origin'],
            connection['token'],
            persist: false,
          ),
          isTrue,
        );
        expect(controller.persona, before['content']);
        await controller.syncMemoryBackup();
        expect(controller.persona, before['content']);
        await controller.syncMemoryBackup();
        expect(controller.persona, before['content']);
        expect(await controller.refreshPersona(), isTrue);
        expect(controller.persona, before['content']);
        expect(await api.request('/api/owner-prompt'), ownerBefore);
        final hash = sha256.convert(utf8.encode(controller.persona)).toString();
        await File('${root.path}/live-receipt.json').writeAsString(
          jsonEncode({
            'realHttps': true,
            'staleViewCannotOverride': true,
            'backupUnavailableIsolated': true,
            'personaChars': controller.persona.length,
            'personaSha256': hash,
            'ownerLocked': ownerBefore['locked'],
            'ownerUnchanged': true,
            'formalWrites': 0,
          }),
        );
      } finally {
        controller.dispose();
        api.close();
      }
    },
    skip: connectionPath == null || rootPath == null,
  );
}
