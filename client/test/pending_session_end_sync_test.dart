import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sumoer/voice/pending_session_ends.dart';

void main() {
  late PendingSessionEnds queue;
  setUp(() {
    String? stored;
    queue = PendingSessionEnds(
      read: () async => stored,
      write: (v) async => stored = v,
    );
  });
  const current = {
    'origin': 'http://127.0.0.1:9999',
    'cookie': 'current-cookie',
    'dataIdentity': 'state-A',
  };
  Map<String, dynamic> marker(
    String id, {
    String origin = 'http://127.0.0.1:9999',
    String? identity = 'state-A',
  }) => {
    'origin': origin,
    'sessionId': id,
    'cookie': 'stale-cookie',
    'reason': 'manual',
    'dataIdentity': ?identity,
  };
  test('202 acknowledges with current authentication', () async {
    await queue.save(marker('A'));
    expect(
      await queue.synchronize(
        current: current,
        client: MockClient((request) async {
          expect(request.headers['cookie'], 'current-cookie');
          return http.Response('', 202);
        }),
      ),
      isFalse,
    );
    expect(await queue.snapshot(), isEmpty);
  });
  test(
    'failed old entry does not block current and auth failure is retained',
    () async {
      await queue.save(marker('old'));
      await queue.save(marker('current'));
      expect(
        await queue.synchronize(
          current: current,
          client: MockClient((request) async {
            return http.Response(
              '',
              request.url.path.contains('/old/') ? 401 : 202,
            );
          }),
        ),
        isTrue,
      );
      expect((await queue.snapshot()).map((v) => v['sessionId']), ['old']);
    },
  );
  test('unreachable entry cannot abort later entries', () async {
    await queue.save(marker('current'));
    await queue.save(marker('old'));
    await queue.synchronize(
      current: current,
      client: MockClient((request) async {
        if (request.url.path.contains('/old/')) throw StateError('unreachable');
        return http.Response('', 202);
      }),
    );
    expect((await queue.snapshot()).map((v) => v['sessionId']), ['old']);
  });
  test('legacy origins and different identity are parked without credentials or current error', () async {
    await queue.save(
      marker('legacy', origin: 'http://127.0.0.1:8000', identity: null),
    );
    await queue.save(marker('copy', identity: 'state-B'));
    var requests = 0;
    expect(
      await queue.synchronize(
        current: current,
        client: MockClient((_) async {
          requests++;
          return http.Response('', 202);
        }),
      ),
      isFalse,
    );
    expect(requests, 0);
    expect(await queue.snapshot(), hasLength(2));
  });
  test('known local identity recovers after port rotation', () async {
    await queue.save(marker('A', origin: 'http://127.0.0.1:8000'));
    await queue.synchronize(
      current: current,
      client: MockClient((request) async {
        expect(request.url.port, 9999);
        expect(request.headers['cookie'], 'current-cookie');
        return http.Response('', 202);
      }),
    );
    expect(await queue.snapshot(), isEmpty);
  });
  test('successful request preserves concurrent newer marker', () async {
    await queue.save(marker('A'));
    await queue.synchronize(
      current: current,
      client: MockClient((_) async {
        await queue.save(marker('A'));
        return http.Response('', 202);
      }),
    );
    expect(await queue.snapshot(), hasLength(1));
  });
}
