import 'dart:convert';
import 'dart:io';
import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/sumoer_api.dart';
import 'package:sumoer/data/memory_backup.dart';

class StartupController extends AppController {
  StartupController({bool fail = false})
    : super(
        remoteSupported: false,
        apiFactory: (uri, token, pin, port) => SumoerApi(
          origin: uri,
          token: token,
          client: MockClient(
            (request) async => http.Response(
              jsonEncode(
                request.url.path == '/api/connection'
                    ? {'ok': true, 'dataIdentity': 'cloud'}
                    : {
                        'content': 'cloud persona',
                        'turns': [],
                        'memories': [],
                        'dreams': [],
                      },
              ),
              fail ? 503 : 200,
            ),
          ),
        ),
      );
  int localStarts = 0;
  @override
  Future<bool> restartLocalBackend() async {
    localStarts++;
    return false;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('sumoer/credentials'),
          (call) async => (call.arguments as Map)['bytes'],
        );
  });
  Map<String, Object> saved(String address) => {
    'currentConnection': 'manualHttps',
    'secure.origin': base64Encode(utf8.encode(address)),
    'secure.access': base64Encode(utf8.encode('fixture-token')),
    'restoredMemoryProfile':
        '${Platform.environment['USERPROFILE']}/.sumoer-companion/recovered-stores/12345678-1234-1234-1234-123456789abc',
  };
  test(
    'user data directory and old recovered profile cannot override saved cloud',
    () async {
      SharedPreferences.setMockInitialValues(saved('https://cloud.test'));
      final model = StartupController();
      try {
        await model.initialize(
          args: ['--sumoer-user-data-dir=C:/controlled-copy'],
        );
        expect(model.localStarts, 0);
        expect(model.connected, isTrue);
        expect(model.origin, 'https://cloud.test');
      } finally {
        model.dispose();
      }
    },
  );
  for (final address in ['', 'http://127.0.0.1:49242', 'https://cloud.test']) {
    test(
      'missing legacy or unavailable endpoint stays disconnected: $address',
      () async {
        SharedPreferences.setMockInitialValues(saved(address));
        final model = StartupController(fail: true);
        try {
          await model.initialize();
          expect(model.localStarts, 0);
          expect(model.connected, isFalse);
          expect(model.error, isNotNull);
        } finally {
          model.dispose();
        }
      },
    );
  }
  test('legacy loopback and remote pairing credential cannot start a second daily source', () async {
    final state = saved('http://127.0.0.1:49242')
      ..['currentConnection'] = 'computer'
      ..['secure.remoteCredential'] = base64Encode(
        utf8.encode('sumoer-easytier-v1:preserved-old-pairing'),
      );
    SharedPreferences.setMockInitialValues(state);
    final model = StartupController();
    try {
      await model.initialize();
      expect(model.localStarts, 0);
      expect(model.connected, isFalse);
      expect(model.error, contains('尚未连接服务器'));
      final prefs = await SharedPreferences.getInstance();
      expect(
        prefs.getString('secure.remoteCredential'),
        state['secure.remoteCredential'],
      );
    } finally {
      model.dispose();
    }
  });
  test(
    'offline preservation rejects edits without changing existing view',
    () async {
      final model = StartupController()
        ..offlineMemoryMode = true
        ..persona = 'preserved';
      try {
        expect(await model.savePersona('changed'), isFalse);
        expect(
          await model.saveMemory('id', 'changed', 'changed', 'fact'),
          isFalse,
        );
        expect(await model.deleteMemory('id'), isFalse);
        expect(model.persona, 'preserved');
      } finally {
        model.dispose();
      }
    },
  );
  test('backup recovery only materializes preservation files and retains selected service and preferences', () async {
    SharedPreferences.setMockInitialValues(saved('https://cloud.test'));
    var restores = 0;
    final model = AppController(
      memoryProfileRestorer: (root, generation) async {
        restores++;
        return '$root/recovered-stores/12345678-1234-1234-1234-123456789abc';
      },
      apiFactory: (uri, token, pin, port) => SumoerApi(
        origin: uri,
        token: token,
        client: MockClient(
          (request) async => http.Response(
            jsonEncode(
              request.url.path == '/api/connection'
                  ? {'ok': true, 'dataIdentity': 'cloud'}
                  : {
                      'content': 'cloud persona',
                      'turns': [],
                      'memories': [],
                      'dreams': [],
                    },
            ),
            200,
          ),
        ),
      ),
    );
    try {
      expect(
        await model.connect('https://cloud.test', 'fixture', persist: false),
        isTrue,
      );
      final selected = model.api;
      final prefs = await SharedPreferences.getInstance();
      final before = {for (final key in prefs.getKeys()) key: prefs.get(key)};
      expect(
        await model.restoreMemoryBackup(
          MemoryBackupGeneration(
            Directory('fixture-backup'),
            {},
            DateTime(2026),
          ),
        ),
        isTrue,
      );
      expect(restores, 1);
      expect(identical(model.api, selected), isTrue);
      expect(model.connected, isTrue);
      expect(model.preservedMemoryDirectory, contains('recovered-stores'));
      expect({for (final key in prefs.getKeys()) key: prefs.get(key)}, before);
    } finally {
      model.dispose();
    }
  });
  test('successful switch clears previous cards before new refresh and rejects late history', () async {
    final slow = Completer<http.Response>();
    var hold = false;
    final model = AppController(
      apiFactory: (uri, token, pin, port) => SumoerApi(
        origin: uri,
        token: token,
        client: MockClient((request) async {
          if (uri.host == 'first.test' &&
              hold &&
              request.url.path == '/api/history') {
            return slow.future;
          }
          return http.Response(
            jsonEncode(
              request.url.path == '/api/connection'
                  ? {'ok': true, 'dataIdentity': uri.host}
                  : {
                      'content': uri.host,
                      'turns': [
                        {'id': 1, 'content': uri.host},
                      ],
                      'memories': [
                        {'id': uri.host},
                      ],
                      'dreams': [],
                    },
            ),
            200,
          );
        }),
      ),
    );
    try {
      expect(
        await model.connect('https://first.test', 'fixture', persist: false),
        isTrue,
      );
      hold = true;
      final oldRead = model.refreshAll();
      expect(
        await model.connect('https://second.test', 'fixture', persist: false),
        isTrue,
      );
      slow.complete(
        http.Response(
          jsonEncode({
            'turns': [
              {'id': 9, 'content': 'late old content'},
            ],
          }),
          200,
        ),
      );
      await oldRead;
      expect(model.history.single['content'], 'second.test');
      expect(model.memories.single['id'], 'second.test');
      expect(model.persona, 'second.test');
    } finally {
      if (!slow.isCompleted) {
        slow.complete(http.Response('{}', 200));
      }
      model.dispose();
    }
  });
}
