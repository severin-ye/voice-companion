import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';

import 'recovery_journal.dart';

/// A single storage isolate serializes flushed journal transactions off capture/UI.
class RecoveryWorker {
  RecoveryWorker._(this._port, this._isolate, this._state);
  final SendPort _port;
  final Isolate _isolate;
  Map<String, dynamic> _state;
  static Future<RecoveryWorker> open(
    File file, {
    int maxBytes = 32 * 1024 * 1024,
    int testWriteDelayMs = 0,
  }) async {
    final ready = ReceivePort();
    final isolate = await Isolate.spawn(_run, [
      ready.sendPort,
      file.path,
      maxBytes,
      testWriteDelayMs,
    ]);
    final result = Map<String, dynamic>.from(await ready.first as Map);
    ready.close();
    if (result['error'] != null) {
      isolate.kill();
      throw StateError('${result['error']}');
    }
    return RecoveryWorker._(
      result['port'] as SendPort,
      isolate,
      Map<String, dynamic>.from(result['state'] as Map),
    );
  }

  static void _run(List<dynamic> args) async {
    final ready = args[0] as SendPort;
    final port = ReceivePort();
    late RecoveryJournal journal;
    try {
      journal = RecoveryJournal(
        File(args[1] as String),
        maxBytes: args[2] as int,
      );
      ready.send({'port': port.sendPort, 'state': journal.summary});
    } catch (e) {
      ready.send({'error': '$e'});
      port.close();
      return;
    }
    await for (final raw in port) {
      final request = raw as List;
      final operation = request[0] as String, value = request[1];
      final reply = request[2] as SendPort;
      try {
        if (args[3] as int > 0 && !['pending', 'cached'].contains(operation)) {
          sleep(Duration(milliseconds: args[3] as int));
        }
        dynamic result;
        switch (operation) {
          case 'stage':
            result = journal.stage(Map<String, dynamic>.from(value as Map));
          case 'ack':
            journal.ack(value as String);
          case 'receive':
            result = journal.receive(Map<String, dynamic>.from(value as Map));
          case 'cancel':
            journal.cancel(value as String);
          case 'progress':
            journal.progress(
              value[0] as String,
              value[1] as int,
              value[2] as int,
            );
          case 'complete':
            result = journal.complete(value as String);
          case 'reserve':
            journal.reserveUtterance(value as String);
          case 'suspend':
            journal.suspendCapture();
          case 'end':
            journal.end();
          case 'pending':
            result = journal.pending;
          case 'cached':
            result = journal.cachedPlayback;
          case 'close':
            reply.send({'state': journal.summary});
            port.close();
            return;
        }
        reply.send({'result': result, 'state': journal.summary});
      } catch (e) {
        reply.send({'error': '$e'});
      }
    }
  }

  Future<dynamic> _call(String operation, [dynamic value]) async {
    final reply = ReceivePort();
    _port.send([operation, value, reply.sendPort]);
    final response = Map<String, dynamic>.from(await reply.first as Map);
    reply.close();
    if (response['error'] != null) throw StateError('${response['error']}');
    _state = Map<String, dynamic>.from(response['state'] as Map);
    return response['result'];
  }

  bool get captureSuspended => _state['captureSuspended'] == true;
  Future<void> suspendCapture() async {
    await _call('suspend');
  }

  int get afterEventId => _state['afterEventId'] as int;
  List<String> get cancelled => List<String>.from(_state['cancelled'] as List);
  Map<String, dynamic> get playback =>
      Map<String, dynamic>.from(_state['playback'] as Map);
  bool get greeted => _state['greeted'] == true;
  bool get ended => _state['ended'] == true;
  int get utteranceSequence => _state['utteranceSequence'] as int;
  Map<String, dynamic>? get interruptedCapture =>
      _state['interruptedCapture'] == null
      ? null
      : Map<String, dynamic>.from(_state['interruptedCapture'] as Map);
  bool completed(String id) => (_state['completed'] as List).contains(id);
  Future<Map<String, dynamic>> stage(Map<String, dynamic> m) async =>
      Map<String, dynamic>.from(await _call('stage', m) as Map);
  Future<void> ack(String id) async {
    await _call('ack', id);
  }

  Future<bool> receive(Map<String, dynamic> m) async =>
      await _call('receive', m) as bool;
  Future<void> cancel(String id) async {
    await _call('cancel', id);
  }

  Future<void> progress(String id, int seq, int bytes) async {
    await _call('progress', [id, seq, bytes]);
  }

  Future<Map<String, dynamic>> complete(String id) async =>
      Map<String, dynamic>.from(await _call('complete', id) as Map);
  Future<void> reserveUtterance(String id) async {
    await _call('reserve', id);
  }

  Future<void> end() async {
    await _call('end');
  }

  Future<List<Map<String, dynamic>>> pending() async =>
      (await _call('pending') as List)
          .map((v) => Map<String, dynamic>.from(v as Map))
          .toList();
  Future<List<Map<String, dynamic>>> cachedPlayback() async =>
      (await _call('cached') as List)
          .map((v) => Map<String, dynamic>.from(v as Map))
          .toList();
  Future<void> close() async {
    await _call('close');
    _isolate.kill();
  }

  static Future<Map<String, dynamic>> readPending(File active) =>
      Isolate.run(() {
        if (!active.existsSync()) return <String, dynamic>{};
        final meta = Map<String, dynamic>.from(
          jsonDecode(active.readAsStringSync()) as Map,
        );
        final journalFile = File('${active.parent.path}/${meta['journal']}');
        if (!journalFile.existsSync() ||
            RecoveryJournal(journalFile, maxBytes: 128 * 1024 * 1024).ended) {
          return <String, dynamic>{};
        }
        return <String, dynamic>{
          'pendingRecoverySessionId': meta['sessionId'],
          'pendingRecoveryMetadata': meta,
        };
      });
}
