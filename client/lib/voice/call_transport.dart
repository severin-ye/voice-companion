import 'dart:async';

abstract class CallTransport {
  Stream<Map<String, dynamic>> get events;
  Future<Map<String, dynamic>> attach();
  Future<void> start(Map<String, dynamic> config);
  Future<void> stop({String reason = 'manual'});
  Future<void> settings(Map<String, dynamic> config);
  Future<void> preview(String kind, double gain);
  Future<void> dispose();
}
