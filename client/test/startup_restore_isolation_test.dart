import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/memory_backup.dart';
import 'package:sumoer/data/sumoer_api.dart';

class StalledBackup extends MemoryBackupService {
  StalledBackup(Directory root, MemoryBackupTransport transport, this.gate)
    : super(userDataRoot: root, transport: transport);
  final Completer<void> gate;
  final entered = Completer<void>();
  int syncs = 0;
  @override
  Future<MemoryBackupGeneration?> loadLocalSource({
    required String expectedStoreId,
    required String expectedDataIdentity,
  }) async {
    entered.complete();
    await gate.future;
    return null;
  }

  @override
  Future<void> syncNow() async {
    syncs++;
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
  for (final malformedCues in [false, true]) {
    test(
      'saved HTTPS restores independently of offline backup and cue parsing ($malformedCues)',
      () async {
        final state = <String, Object>{
          'currentConnection': 'manualHttps',
          'secure.origin': base64Encode(utf8.encode('https://cloud.test')),
          'secure.access': base64Encode(utf8.encode('fixture-token')),
          'memoryBackupSource': jsonEncode({
            'storeId': '12345678-1234-1234-1234-123456789abc',
            'dataIdentity': '0123456789abcdef',
          }),
          if (malformedCues) 'voiceCues': '{broken',
        };
        SharedPreferences.setMockInitialValues(state);
        final root = await Directory.systemTemp.createTemp('sumoer-startup-');
        final gate = Completer<void>();
        final model = AppController(
          remoteSupported: false,
          memoryBackupFactory: (_, transport, changed) =>
              StalledBackup(root, transport, gate),
          apiFactory: (uri, token, pin, port) => SumoerApi(
            origin: uri,
            token: token,
            client: MockClient(
              (request) async => http.Response(
                jsonEncode(
                  request.url.path == '/api/connection'
                      ? {'ok': true, 'dataIdentity': 'cloud'}
                      : {
                          'content': 'server persona',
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
        final startup = model.initialize(
          args: ['--sumoer-user-data-dir=${root.path}'],
        );
        try {
          await Future<void>.delayed(const Duration(milliseconds: 250));
          expect(model.origin, 'https://cloud.test');
          expect(model.connected, isTrue);
          final prefs = await SharedPreferences.getInstance();
          expect({
            for (final key in prefs.getKeys()) key: prefs.get(key),
          }, state);
        } finally {
          gate.complete();
          await startup;
          model.dispose();
          await root.delete(recursive: true);
        }
      },
      skip: !Platform.isWindows,
    );
  }

  for (final disposeDuringRead in [false, true]) {
    test(
      'late offline backup cannot resume after switch/dispose ($disposeDuringRead)',
      () async {
        SharedPreferences.setMockInitialValues({
          'currentConnection': 'manualHttps',
          'secure.origin': base64Encode(
            utf8.encode('https://unavailable.test'),
          ),
          'secure.access': base64Encode(utf8.encode('fixture-token')),
          'memoryBackupSource': jsonEncode({
            'storeId': '12345678-1234-1234-1234-123456789abc',
            'dataIdentity': '0123456789abcdef',
          }),
        });
        final root = await Directory.systemTemp.createTemp(
          'sumoer-startup-race-',
        );
        final gate = Completer<void>();
        late StalledBackup backup;
        final model = AppController(
          remoteSupported: false,
          memoryBackupFactory: (_, transport, changed) =>
              backup = StalledBackup(root, transport, gate),
          apiFactory: (uri, token, pin, port) => SumoerApi(
            origin: uri,
            token: token,
            client: MockClient(
              (request) async => http.Response(
                jsonEncode(
                  request.url.path == '/api/connection'
                      ? {'ok': true, 'dataIdentity': uri.host}
                      : {
                          'content': uri.host,
                          'turns': [],
                          'memories': [],
                          'dreams': [],
                        },
                ),
                uri.host == 'unavailable.test' ? 503 : 200,
              ),
            ),
          ),
        );
        final startup = model.initialize(
          args: ['--sumoer-user-data-dir=${root.path}'],
        );
        var disposed = false;
        try {
          // Wait for the fallback disk read, without completing that read.
          await Future<void>.delayed(const Duration(milliseconds: 250));
          await backup.entered.future.timeout(const Duration(seconds: 2));
          expect(model.origin, 'https://unavailable.test');
          if (disposeDuringRead) {
            model.dispose();
            disposed = true;
          } else {
            expect(
              await model.connect(
                'https://selected.test',
                'fixture',
                persist: false,
              ),
              isTrue,
            );
          }
          gate.complete();
          await startup;
          expect(backup.syncs, 0);
          if (!disposeDuringRead) {
            expect(model.origin, 'https://selected.test');
            expect(model.persona, 'selected.test');
            expect(model.connected, isTrue);
          }
        } finally {
          if (!gate.isCompleted) gate.complete();
          await startup;
          if (!disposed) model.dispose();
          await root.delete(recursive: true);
        }
      },
      skip: !Platform.isWindows,
    );
  }

  testWidgets(
    'late restored address appears and later changes preserve user input',
    (tester) async {
      final model = AppController();
      try {
        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(body: ConnectionForm(model: model)),
          ),
        );
        final field = find.byType(TextField).first;
        model.origin = 'https://restored.test';
        model.update();
        await tester.pump();
        expect(
          tester.widget<TextField>(field).controller!.text,
          'https://restored.test',
        );
        await tester.enterText(field, 'https://user-input.test');
        await tester.enterText(find.byType(TextField).last, 'user-token');
        model.origin = 'https://another.test';
        model.update();
        await tester.pump();
        expect(
          tester.widget<TextField>(field).controller!.text,
          'https://user-input.test',
        );
        expect(
          tester
              .widget<TextField>(find.byType(TextField).last)
              .controller!
              .text,
          'user-token',
        );
        await tester.enterText(field, '');
        model.origin = 'https://third.test';
        model.update();
        await tester.pump();
        expect(tester.widget<TextField>(field).controller!.text, isEmpty);
      } finally {
        await tester.pumpWidget(const SizedBox.shrink());
        model.dispose();
      }
    },
  );
}
