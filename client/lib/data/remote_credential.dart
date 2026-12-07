import 'dart:convert';
import 'lan_credential.dart';

class RemoteCredential {
  RemoteCredential._(this.origin, this.token, this.certificateSha256, this.networkName, this.networkSecret, this.peers, this.lanOrigins);
  static const prefix = 'sumoer-easytier-v1:';
  static const approvedPeers = ['tcp://public.easytier.cn:11010', 'tcp://us01.225284.xyz:11010'];
  final Uri origin;
  final String token, certificateSha256, networkName, networkSecret;
  final List<String> peers, lanOrigins;
  Map<String, dynamic> get nativeConfig => {'origin': origin.toString(), 'networkName': networkName, 'networkSecret': networkSecret, 'peers': peers};
  static RemoteCredential parse(String raw) {
    try {
      if (!raw.startsWith(prefix) || raw.length > 8192) throw const FormatException();
      final encoded = raw.substring(prefix.length);
      if (!RegExp(r'^[A-Za-z0-9_-]+={0,2}$').hasMatch(encoded)) throw const FormatException();
      final data = jsonDecode(utf8.decode(base64Url.decode(base64Url.normalize(encoded))));
      if (data is! Map<String, dynamic> || data.length != 7) throw const FormatException();
      for (final key in ['origin', 'token', 'certificateSha256', 'networkName', 'networkSecret']) {
        if (data[key] is! String) throw const FormatException();
      }
      if (!RegExp(r'^https://10\.144\.144\.1:[0-9]{1,5}$').hasMatch(data['origin'])) throw const FormatException();
      final origin = validateLanOrigin(Uri.parse(data['origin']));
      if (!RegExp(r'^sumoer-[a-f0-9]{32}$').hasMatch(data['networkName']) ||
          !RegExp(r'^[A-Za-z0-9_-]{32,128}$').hasMatch(data['networkSecret']) ||
          !RegExp(r'^[A-Za-z0-9_-]{32,512}$').hasMatch(data['token']) || !validCertificatePin(data['certificateSha256'])) {
        throw const FormatException();
      }
      if (data['peers'] is! List || data['lanOrigins'] is! List) throw const FormatException();
      final peers = List<String>.from(data['peers']);
      final lan = List<String>.from(data['lanOrigins']);
      if (peers.isEmpty || peers.length > 2 || peers.toSet().length != peers.length || peers.any((peer) => !approvedPeers.contains(peer)) || lan.length > 16) throw const FormatException();
      for (final address in lan) {
        if (!RegExp(r'^https://(?:[0-9.]+|\[[0-9a-fA-F:]+\]):[0-9]{1,5}$').hasMatch(address)) throw const FormatException();
        final candidate = validateLanOrigin(Uri.parse(address));
        if (candidate.port != origin.port || candidate.host == origin.host) throw const FormatException();
      }
      return RemoteCredential._(origin, data['token'], data['certificateSha256'], data['networkName'], data['networkSecret'], List.unmodifiable(peers), List.unmodifiable(lan));
    } catch (_) { throw const FormatException('跨网络连接凭证无效，请从电脑重新复制完整凭证'); }
  }
}
