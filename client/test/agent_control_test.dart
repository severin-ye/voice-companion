import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sumoer/app.dart';
import 'package:sumoer/app_controller.dart';
import 'package:sumoer/data/agent_control.dart';

class Controller extends AppController {
  int shutdowns = 0;
  @override
  Future<void> shutdown() async {
    shutdowns++;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test(
    'an old frame cannot make a navigation callback count as rendered',
    () async {
      final renderer = AgentRenderer()..recordFrame();
      renderer.bind(navigate: (_) async {}, currentPage: () => 'memory');
      await expectLater(
        renderer.navigate('memory'),
        throwsA(isA<AgentCommandException>()),
      );
    },
  );
  late Directory root;
  late Controller model;
  late AgentRenderer renderer;
  late AgentControl control;
  late HttpClient client;
  late Map<String, dynamic> discovery;
  late int exits;
  setUp(() async {
    HttpOverrides.global = null;
    SharedPreferences.setMockInitialValues({});
    root = await Directory.systemTemp.createTemp('sumoer-agent-test-');
    model = Controller();
    renderer = AgentRenderer();
    exits = 0;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('sumoer/lifecycle'),
          (call) async => call.method == 'agentWindowState'
              ? {'firstFrame': true, 'visible': false, 'pid': pid}
              : null,
        );
    control = AgentControl(
      model: model,
      renderer: renderer,
      dataRoot: root,
      protectDirectory: (_) async => true,
      completeExit: () async {
        exits++;
      },
    );
    expect(await control.start(), true);
    discovery = jsonDecode(
      await File('${root.path}/agent/instance.json').readAsString(),
    );
    client = HttpClient();
  });
  tearDown(() async {
    client.close(force: true);
    await control.close();
    model.dispose();
    await root.delete(recursive: true);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('sumoer/lifecycle'),
          null,
        );
  });
  Future<Map<String, dynamic>> command(
    String name, {
    String? auth,
    String? origin,
    String? host,
    String? instanceId,
    Map<String, dynamic> extra = const {},
    String? body,
  }) async {
    final request = await client.postUrl(
      Uri.parse('http://127.0.0.1:${discovery['port']}/v1/command'),
    );
    request.headers.set(
      'Authorization',
      auth ?? 'Bearer ${discovery['token']}',
    );
    if (origin != null) request.headers.set('Origin', origin);
    if (host != null) request.headers.set('Host', host);
    request.write(
      body ??
          jsonEncode({
            'command': name,
            'instanceId': instanceId ?? control.instanceId,
            ...extra,
          }),
    );
    final response = await request.close();
    return jsonDecode(await utf8.decoder.bind(response).join());
  }

  test(
    'same-controller status and discovery never return private content',
    () async {
      expect(discovery['format'], 1);
      expect(discovery['pid'], pid);
      expect(discovery['executable'], Platform.resolvedExecutable);
      expect(
        base64Url.decode(base64Url.normalize(discovery['token'])).length,
        32,
      );
      model.health = {
        'version': 'fixture',
        'dataIdentity': 'identity',
        'token': 'private-health',
      };
      model.messages = [
        {'content': 'private-message'},
      ];
      model.persona = 'private-persona';
      model.error = 'private-error';
      model.memories = [
        {'content': 'private-memory'},
      ];
      var result = await command('status');
      expect(result['ok'], true);
      expect(result['result']['connected'], true);
      expect(result['result']['memories']['loaded'], 1);
      expect(result['result']['renderer']['firstFrame'], false);
      expect(result['result']['renderer']['native']['visible'], false);
      expect(jsonEncode(result), isNot(contains('private-')));
      expect(jsonEncode(result), isNot(contains(discovery['token'])));
      model.health = null;
      model.sending = true;
      result = await command('status');
      expect(result['result']['connected'], false);
      expect(result['result']['sending'], true);
    },
  );
  test('auth origin host stale instance unknown command and arbitrary arguments fail', () async {
    for (final pair in [
      [await command('status', auth: 'Bearer wrong'), 'unauthorized'],
      [await command('status', origin: 'null'), 'forbidden'],
      [
        await command('status', host: 'localhost:${discovery['port']}'),
        'forbidden',
      ],
      [await command('status', instanceId: 'other'), 'invalid_request'],
      [await command('owner.edit'), 'unknown_command'],
      [
        await command('status', extra: {'url': 'https://example.test'}),
        'invalid_request',
      ],
    ]) {
      expect((pair[0] as Map)['error']['code'], pair[1]);
    }
  });
  test(
    'oversized malformed requests and disconnected navigation fail safely',
    () async {
      expect(
        (await command('status', body: 'x' * 17000))['error']['code'],
        'request_too_large',
      );
      expect(
        (await command('status', body: '{private-secret'))['error']['code'],
        'invalid_request',
      );
      expect(
        (await command(
          'ui.navigate',
          extra: {'page': 'memory'},
        ))['error']['code'],
        'not_connected',
      );
    },
  );
  test(
    'busy shutdown is rejected and idle shutdown flushes response first',
    () async {
      model.callState = 'connected';
      expect((await command('shutdown'))['error']['code'], 'busy');
      model.callState = 'closed';
      model.sending = true;
      expect((await command('shutdown'))['error']['code'], 'busy');
      expect(model.shutdowns, 0);
      model.sending = false;
      expect((await command('shutdown'))['result']['accepted'], true);
      for (var i = 0; i < 30 && exits == 0; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
      expect(model.shutdowns, 1);
      expect(exits, 1);
      expect(await File('${root.path}/agent/instance.json').exists(), false);
    },
  );
  test(
    'ACL denial is closed and cleanup preserves a newer instance file',
    () async {
      final otherRoot = await Directory.systemTemp.createTemp(
        'sumoer-agent-denied-',
      );
      final denied = AgentControl(
        model: model,
        renderer: renderer,
        dataRoot: otherRoot,
        protectDirectory: (_) async => false,
      );
      try {
        expect(await denied.start(), false);
        expect(
          await File('${otherRoot.path}/agent/instance.json').exists(),
          false,
        );
      } finally {
        await denied.close();
        await otherRoot.delete(recursive: true);
      }
      final file = File('${root.path}/agent/instance.json');
      await file.writeAsString(jsonEncode({'instanceId': 'newer'}));
      await control.close();
      expect(await file.exists(), true);
    },
  );
  test('diagnose reports actual bootstrap completion and safe saved preference results', () async {
    await model.initialize(args: ['--sumoer-user-data-dir=${root.path}']);
    final response = await command('diagnose');
    expect(response['result']['diagnostic']['startupCompleted'], true);
    final startup = response['result']['startup'];
    expect(startup['phase'], 'failed');
    expect(startup['errorCode'], 'saved_connection_unavailable');
    expect(startup['preferences']['read'], 'ok');
    expect(startup['preferences']['hasSavedAddress'], false);
    expect(startup['preferences']['hasSavedToken'], false);
  });

  test('four incomplete requests cap concurrency', () async {
    final pending = <HttpClientRequest>[];
    for (var i = 0; i < 4; i++) {
      final req = await client.postUrl(
        Uri.parse('http://127.0.0.1:${discovery['port']}/v1/command'),
      );
      req.headers.set('Authorization', 'Bearer ${discovery['token']}');
      req.contentLength = 100;
      req.write('{');
      await req.flush();
      pending.add(req);
      unawaited(req.done.then<void>((_) {}, onError: (Object _) {}));
    }
    await Future<void>.delayed(const Duration(milliseconds: 30));
    expect((await command('status'))['error']['code'], 'busy');
    for (final req in pending) {
      req.abort();
    }
  });
  testWidgets('AppShell renderer navigates actual existing pages', (
    tester,
  ) async {
    model.health = {'ok': true};
    await tester.pumpWidget(SumoerApp(model: model, agentRenderer: renderer));
    await tester.pumpAndSettle();
    expect(renderer.summary['firstFrame'], true);
    for (final page in ['call', 'memory', 'history', 'settings']) {
      final navigation = renderer.navigate(page);
      await tester.pumpAndSettle();
      final result = await navigation;
      expect(result['view'], page);
      expect(result['renderer']['errorCount'], 0);
    }
    await expectLater(
      renderer.navigate('owner'),
      throwsA(isA<AgentCommandException>()),
    );
    await tester.pumpWidget(const SizedBox.shrink());
    expect(renderer.summary['bound'], false);
  });
}
