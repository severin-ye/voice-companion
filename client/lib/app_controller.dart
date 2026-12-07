import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'data/secure_store.dart';
import 'data/chat_recovery.dart';

import 'package:shared_preferences/shared_preferences.dart';
import 'package:uuid/uuid.dart';

import 'data/sumoer_api.dart';
import 'data/local_backend.dart';
import 'data/memory_backup.dart';
import 'data/memory_sync.dart';

import 'package:crypto/crypto.dart';

import 'data/lan_credential.dart';
import 'data/lan_tls.dart';
import 'data/remote_credential.dart';
import 'data/remote_tunnel.dart';
import 'data/automatic_tunnel.dart';
import 'data/connection_credential.dart';
import 'data/bluetooth_host.dart';
import 'voice/call_transport.dart';
import 'voice/windows_call.dart';
import 'voice/voice_preferences.dart';

enum PhoneCallLayout { conversation, bedside }

class AppController extends ChangeNotifier {
  AppController({
    SumoerApi? apiClient,
    SumoerApi? api,
    CallTransport? voice,
    ChatRecoveryJournal? chatJournal,
    SumoerApi Function(Uri, String, String?, int?)? apiFactory,
    RemoteTunnel? remoteTunnel,
    AutomaticTunnel? automaticTunnel,
    bool? remoteSupported,
    Future<String> Function(String, MemoryBackupGeneration)?
    memoryProfileRestorer,
    MemoryBackupService Function(
      Directory,
      MemoryBackupTransport,
      void Function(MemoryBackupStatus),
    )?
    memoryBackupFactory,
    // Keep the public injection name while the implementation field stays private.
    // ignore: prefer_initializing_formals
  }) : _api = api ?? apiClient,
       // Public injection names are part of the existing constructor API.
       // ignore: prefer_initializing_formals
       _voice = voice,
       // ignore: prefer_initializing_formals
       _apiFactory = apiFactory,
       _remote = remoteTunnel ?? RemoteTunnel(),
       _automatic = automaticTunnel ?? AutomaticTunnel(),
       _remoteSupported = remoteSupported ?? Platform.isAndroid {
    _memoryBackupFactory = memoryBackupFactory;
    _chatJournal = chatJournal ?? ChatRecoveryJournal();
    _memoryProfileRestorer =
        memoryProfileRestorer ?? LocalBackend.restoreMemoryProfile;
    _voiceEvents = _voice?.events.listen(_onVoice);
    _connectionEvents = _automatic.events.listen(_onConnectionState);
  }
  SumoerApi? _api;
  final CallTransport? _voice;
  StreamSubscription<Map<String, dynamic>>? _voiceEvents, _chat;
  Completer<void>? _chatDone;
  int _chatEpoch = 0;
  late final ChatRecoveryJournal _chatJournal;
  Future<void> _chatCheckpoint = Future.value();
  Future<void>? _chatResumeFlight;
  Map<String, dynamic>? _activeChatEntry;
  String? _activeChatScope, _blockedChatScope;
  SumoerApi? _activeChatService;
  Map<String, dynamic>? _pendingRecoveryVoice;
  bool get _recoverableChat => health?['conversationRecoveryVersion'] == 1;
  String _scopeFor(SumoerApi service) =>
      '${service.recoveryScope}:${health?['dataIdentity'] ?? health?['instance']?['dataIdentity'] ?? 'unknown'}';
  SharedPreferences? _prefs;
  PhoneCallLayout phoneCallLayout = PhoneCallLayout.conversation;

  // Display-only preference: never send this through voice settings or HTTP.
  Future<void> loadPhoneCallLayout() async {
    _prefs ??= await SharedPreferences.getInstance();
    phoneCallLayout = _prefs?.getString('phoneCallLayout') == 'bedside'
        ? PhoneCallLayout.bedside
        : PhoneCallLayout.conversation;
    update();
  }

  Future<void> setPhoneCallLayout(PhoneCallLayout layout) async {
    phoneCallLayout = layout;
    update();
    _prefs ??= await SharedPreferences.getInstance();
    await _prefs?.setString('phoneCallLayout', layout.name);
  }

  String memorySortMode = 'importance', memorySortOrder = 'desc';
  Future<void> loadMemorySort() async {
    _prefs ??= await SharedPreferences.getInstance();
    final mode = _prefs?.getString('memorySortMode');
    memorySortMode = ['importance', 'created', 'updated'].contains(mode)
        ? mode!
        : 'importance';
    memorySortOrder = _prefs?.getString('memorySortOrder') == 'asc'
        ? 'asc'
        : 'desc';
    update();
  }

  Future<void> setMemorySort({
    required String mode,
    required String order,
  }) async {
    if (!['importance', 'created', 'updated'].contains(mode) ||
        !['asc', 'desc'].contains(order)) {
      return;
    }
    memorySortMode = mode;
    memorySortOrder = order;
    update();
    _prefs ??= await SharedPreferences.getInstance();
    await _prefs?.setString('memorySortMode', mode);
    await _prefs?.setString('memorySortOrder', order);
  }

  Timer? _refresh;
  Future<void>? _lanRefreshing;
  int _lanRefreshEpoch = 0;
  bool _disposed = false;
  int _callAttempt = 0;
  Stopwatch? _callClock;
  final _secure = const SecureStore();
  final LocalBackend _local = LocalBackend();
  final _previousLocalBackends = <LocalBackend>[];
  MemoryBackupService Function(
    Directory,
    MemoryBackupTransport,
    void Function(MemoryBackupStatus),
  )?
  _memoryBackupFactory;
  MemoryBackupService? _memoryBackup;
  late final Future<String> Function(String, MemoryBackupGeneration)
  _memoryProfileRestorer;
  String? preservedMemoryDirectory;
  MemorySyncJournal? _memoryJournal;
  Map<String, dynamic>? _memoryBaseView;
  String? _memoryViewSnapshot;
  Future<void>? _memoryWorkspaceFlight;
  Timer? _memoryWorkspaceTimer;
  int memorySyncPendingCount = 0;
  bool personaHasLocalDraft = false;
  List<Map<String, dynamic>> memorySyncConflicts = [];
  bool offlineMemoryMode = false;
  bool get canUseOfflineMemory => _memoryBaseView != null;
  String? get memorySyncStoreId => _memoryJournal?.storeId;
  String get personaEditSource =>
      '$_connectionEpoch:${identityHashCode(_api)}:${health?['dataIdentity']}:${health?['instance']?['dataIdentity']}:${health?['instance']?['storeId']}:$offlineMemoryMode';
  String? _onlinePersona;
  SumoerApi? _personaApi;
  String? _personaSource;
  Future<bool>? _personaRefreshing;
  String? _personaRefreshSource;
  int _personaReadEpoch = 0;
  void _invalidatePersonaReads() {
    _personaReadEpoch++;
    _personaRefreshing = null;
    _personaRefreshSource = null;
  }

  bool get _hasOnlinePersona =>
      !offlineMemoryMode &&
      identical(_personaApi, _api) &&
      _personaSource == personaEditSource &&
      _onlinePersona != null;

  Future<bool> refreshPersona() {
    if (offlineMemoryMode) return Future.value(_memoryBaseView != null);
    final source = personaEditSource;
    if (_personaRefreshing != null && _personaRefreshSource == source) {
      return _personaRefreshing!;
    }
    _personaRefreshSource = source;
    final request = _refreshPersonaInner();
    _personaRefreshing = request;
    return request.whenComplete(() {
      if (identical(_personaRefreshing, request)) _personaRefreshing = null;
    });
  }

  Future<bool> _refreshPersonaInner() async {
    final service = _api, source = personaEditSource;
    final readEpoch = _personaReadEpoch;
    if (service == null || _disposed) return false;
    try {
      final result = await service.persona();
      if (_disposed ||
          readEpoch != _personaReadEpoch ||
          source != personaEditSource ||
          !identical(service, _api)) {
        return false;
      }
      if (result['content'] is! String) throw StateError('人设响应无效');
      _onlinePersona = result['content'] as String;
      _personaApi = service;
      _personaSource = source;
      persona = _onlinePersona!;
      await _refreshMemoryJournalState();
      if (_disposed ||
          readEpoch != _personaReadEpoch ||
          source != personaEditSource ||
          !identical(service, _api)) {
        return false;
      }
      update();
      return true;
    } catch (_) {
      if (!_disposed &&
          readEpoch == _personaReadEpoch &&
          source == personaEditSource) {
        error = '人设暂时无法刷新，请重试；已有草稿仍保留';
        update();
      }
      return false;
    }
  }

  bool get _sharedMemoryWorkspace =>
      _memoryJournal != null &&
      (offlineMemoryMode ||
          health?['instance']?['mode'] == 'server' ||
          health == null);
  Future<void> _prepareMemoryJournal(
    String storeId,
    String identity,
    MemoryBackupService service,
  ) async {
    final journal = MemorySyncJournal(
      userDataRoot: service.userDataRoot,
      storeId: storeId,
      dataIdentity: identity,
    );
    _memoryJournal = journal;
    final view = await journal.loadView();
    if (_disposed || !identical(journal, _memoryJournal)) return;
    _memoryBaseView = view;
    _memoryViewSnapshot = _memoryBaseView?['source']?['snapshotId'];
    await _refreshMemoryJournalState();
  }

  Future<void> _refreshMemoryJournalState() async {
    final journal = _memoryJournal;
    if (journal == null) return;
    final pending = await journal.pendingCount(),
        conflicts = await journal.conflicts();
    if (!identical(journal, _memoryJournal) || _disposed) return;
    memorySyncPendingCount = pending;
    memorySyncConflicts = conflicts;
    if (_memoryBaseView != null) {
      final view = await journal.projectView(
        _memoryBaseView!,
        authoritativePersona: _hasOnlinePersona ? _onlinePersona : null,
      );
      if (!identical(journal, _memoryJournal) || _disposed) return;
      memories = _maps(view['memories']);
      personaHasLocalDraft =
          _hasOnlinePersona && view['persona'] != _onlinePersona;
      persona = '${view['persona'] ?? ''}';
      if (offlineMemoryMode) {
        history = _maps(view['history']?['turns']);
        historyTotal = view['history']?['total'] as int? ?? history.length;
      }
    }
    update();
  }

  Future<void> _synchronizeMemoryWorkspace() =>
      _memoryWorkspaceFlight ??= _synchronizeMemoryWorkspaceInner()
          .whenComplete(() => _memoryWorkspaceFlight = null);
  Future<void> _synchronizeMemoryWorkspaceInner() async {
    final journal = _memoryJournal, service = _memoryBackup, selected = _api;
    if (journal == null || service == null) return;
    if (selected != null && health?['instance']?['mode'] == 'server') {
      final pendingBefore = await journal.pendingCount();
      await journal.flush((request) async {
        if (!identical(journal, _memoryJournal) ||
            !identical(selected, _api) ||
            _disposed) {
          throw StateError('Connection changed');
        }
        return selected.request(
          '/api/memory-sync/operations',
          method: 'POST',
          body: request,
        );
      });
      if (!identical(journal, _memoryJournal) ||
          !identical(selected, _api) ||
          _disposed) {
        return;
      }
      if (pendingBefore > 0) _invalidatePersonaReads();
      await refreshPersona();
    }
    if (!identical(journal, _memoryJournal) || _disposed) return;
    await service.syncNow();
    if (!identical(journal, _memoryJournal) || _disposed) return;
    final latest = await service.listLatest();
    if (latest != null &&
        latest.manifest['snapshotId'] != _memoryViewSnapshot) {
      try {
        final view = await LocalBackend.readMemoryView(
          service.userDataRoot.path,
          latest,
        );
        if (!identical(journal, _memoryJournal) || _disposed) return;
        if (view['source']?['storeId'] != journal.storeId ||
            view['source']?['dataIdentity'] != journal.dataIdentity) {
          throw StateError('View source mismatch');
        }
        await journal.saveView(view);
        _memoryBaseView = view;
        _memoryViewSnapshot = latest.manifest['snapshotId'];
      } catch (_) {
        /* Existing verified view and drafts remain usable. */
      }
    }
    await _refreshMemoryJournalState();
  }

  Future<bool> openOfflineMemory() async {
    if (_memoryBaseView == null) await _synchronizeMemoryWorkspace();
    if (_memoryBaseView == null) {
      error = '尚无可查看的完整本地记忆，请先完成一次同步';
      update();
      return false;
    }
    offlineMemoryMode = true;
    await _refreshMemoryJournalState();
    update();
    return true;
  }

  Future<bool> resolveMemorySyncConflict(
    String operationId,
    bool useLocal,
  ) async {
    try {
      await _memoryJournal!.resolve(operationId, useLocal);
      await _refreshMemoryJournalState();
      unawaited(_synchronizeMemoryWorkspace());
      return true;
    } catch (_) {
      error = '这条冲突暂时无法处理，原始修改仍已保存，请重新同步后重试';
      update();
      return false;
    }
  }

  Future<Map<String, dynamic>> memoryHistoryFor(String id) async {
    if (!offlineMemoryMode) {
      try {
        return await api.memoryHistory(id);
      } catch (_) {}
    }
    final revisions = List<dynamic>.from(
      _memoryBaseView?['versions']?[id] as List? ?? [],
    );
    final journal = _memoryJournal;
    if (journal != null) {
      for (final entry in await journal.entries()) {
        final op = entry['operation'];
        if (op['memoryId'] == id) {
          revisions.add({
            'id': op['operationId'],
            'action': op['kind'] == 'delete' ? 'delete' : 'update',
            'at': op['createdAt'],
            'title': op['card']?['title'],
            'content': op['card']?['content'],
            'source': '电脑编辑记录',
          });
        }
      }
    }
    return {'revisions': revisions};
  }

  String? _backupUserDataRoot;
  MemoryBackupStatus memoryBackupStatus = const MemoryBackupStatus();
  bool restoringMemory = false;
  bool get memoryBackupVisible => Platform.isWindows && _memoryBackup != null;
  String get _backupRoot =>
      _backupUserDataRoot ??
      LocalBackend.resolveUserDataDirectory(_startupArgs, Platform.environment);

  MemoryBackupService _makeMemoryBackup(MemoryBackupTransport transport) {
    late final MemoryBackupService service;
    void changed(MemoryBackupStatus value) {
      if (_disposed || !identical(_memoryBackup, service)) return;
      memoryBackupStatus = value;
      update();
      if (!value.syncing) unawaited(_synchronizeMemoryWorkspace());
    }

    final root = Directory(_backupRoot);
    service =
        _memoryBackupFactory?.call(root, transport, changed) ??
        MemoryBackupService(
          userDataRoot: root,
          transport: transport,
          onStatus: changed,
        );
    return service;
  }

  Future<void> _attachMemoryBackup(
    Map<String, dynamic> connection,
    SumoerApi selected,
  ) async {
    if (!Platform.isWindows) return;
    _memoryBackup?.dispose();
    _memoryBackup = null;
    _memoryWorkspaceTimer?.cancel();
    _memoryJournal = null;
    _memoryBaseView = null;
    _memoryViewSnapshot = null;
    memorySyncPendingCount = 0;
    memorySyncConflicts = [];
    personaHasLocalDraft = false;
    final instance = connection['instance'];
    if (instance is! Map ||
        instance['mode'] != 'server' ||
        selected.origin.scheme != 'https') {
      return;
    }
    final store = instance['storeId'],
        identity = instance['dataIdentity'] ?? connection['dataIdentity'];
    try {
      final service = _makeMemoryBackup(ApiMemoryBackupTransport(selected));
      _memoryBackup = service;
      memoryBackupStatus = const MemoryBackupStatus();
      await _prepareMemoryJournal('$store', '$identity', service);
      if (!identical(_api, selected) || _disposed) return;
      service.start(
        expectedStoreId: '$store',
        expectedDataIdentity: '$identity',
      );
      _memoryWorkspaceTimer = Timer.periodic(
        const Duration(seconds: 5),
        (_) => unawaited(_synchronizeMemoryWorkspace()),
      );
      _prefs ??= await SharedPreferences.getInstance();
      if (_disposed ||
          !identical(_api, selected) ||
          !identical(_memoryBackup, service)) {
        return;
      }
      await _prefs!.setString(
        'memoryBackupSource',
        jsonEncode({'storeId': store, 'dataIdentity': identity}),
      );
    } catch (_) {
      memoryBackupStatus = const MemoryBackupStatus(
        errorCode: 'backup_unavailable',
      );
    }
    update();
  }

  Future<void> _loadOfflineMemoryBackup() async {
    if (!Platform.isWindows || _memoryBackup != null) return;
    try {
      final value = _prefs?.getString('memoryBackupSource');
      if (value == null) return;
      final source = jsonDecode(value) as Map;
      final service = _makeMemoryBackup(_OfflineBackupTransport());
      _memoryBackup = service;
      await _prepareMemoryJournal(
        '${source['storeId']}',
        '${source['dataIdentity']}',
        service,
      );
      if (_disposed || connected || !identical(service, _memoryBackup)) return;
      await service.loadLocalSource(
        expectedStoreId: '${source['storeId']}',
        expectedDataIdentity: '${source['dataIdentity']}',
      );
      if (_disposed || connected || !identical(service, _memoryBackup)) return;
      await _synchronizeMemoryWorkspace();
    } catch (_) {
      memoryBackupStatus = const MemoryBackupStatus(
        errorCode: 'backup_unavailable',
      );
    }
    update();
  }

  Future<void> syncMemoryBackup() async {
    if (_memoryJournal != null) {
      await _synchronizeMemoryWorkspace();
    } else {
      await _memoryBackup?.syncNow();
    }
  }

  Future<List<MemoryBackupGeneration>> memoryBackupGenerations() async =>
      await _memoryBackup?.listGenerations() ?? [];
  Future<void> openMemoryBackupDirectory() async {
    if (!Platform.isWindows) return;
    final root = Directory('$_backupRoot/server-memory-backups');
    if (await root.exists()) {
      await Process.start('explorer.exe', [root.absolute.path]);
    }
  }

  Future<bool> restoreMemoryBackup(MemoryBackupGeneration generation) async {
    if (!Platform.isWindows ||
        calling ||
        sending ||
        connecting ||
        restoringMemory) {
      return false;
    }
    restoringMemory = true;
    error = null;
    update();
    try {
      // Recovery materializes a separate preservation copy only. It must never
      // start a backend, change credentials, or become the active chat store.
      final profile = await _memoryProfileRestorer(_backupRoot, generation);
      if (!LocalBackend.isRecoveredProfile(_backupRoot, profile)) {
        throw StateError('恢复目录不符');
      }
      preservedMemoryDirectory = profile;
      return true;
    } catch (_) {
      error = '本地副本未能恢复，原有资料未改变；请检查完整副本';
      return false;
    } finally {
      restoringMemory = false;
      update();
    }
  }

  List<String> _startupArgs = const [];
  String localStartupState = 'idle';
  final RemoteTunnel _remote;
  final AutomaticTunnel _automatic;
  final _bluetoothHost = BluetoothHost();
  StreamSubscription<Map<String, dynamic>>? _connectionEvents;
  bool _lastConnectionSecurityFailure = false;
  Map<String, dynamic> phoneConnection = {};
  bool connectionSleeping = false;
  bool hasSavedPairing = false;
  // A saved computer pairing is retained independently of the active endpoint.
  bool _manualConnection = false;
  bool _selectingComputer = false;
  bool pairingSecurityIssue = false;
  bool pairingStorageIssue = false;
  bool pairingPermissionIssue = false;
  bool get _pairingNeedsAttention =>
      pairingSecurityIssue || pairingStorageIssue || pairingPermissionIssue;
  bool _foreground = true;
  int _pairingEpoch = 0;
  Future<void>? _pairingRestore;
  Timer? _pairingRetryTimer;
  Completer<void>? _pairingRetryWait;

  String get pairingTitle => connectionSleeping
      ? '连接已休眠'
      : pairingStorageIssue
      ? '配对保存状态需要检查'
      : pairingPermissionIssue
      ? '需要附近设备权限'
      : pairingSecurityIssue
      ? '配对需要核对'
      : phoneConnection['selected'] == false &&
            phoneConnection['recovering'] != true &&
            phoneConnection['running'] == true
      ? '等待电脑选择'
      : '正在找回电脑连接';

  String get pairingDescription => connectionSleeping
      ? '十分钟未说话，通话和后台连接已结束。配对仍保留。'
      : pairingStorageIssue
      ? '原电脑配对仍保留，但暂时无法读取保存状态。请重试；不会自动清空配对或更换身份。'
      : pairingPermissionIssue
      ? '请允许附近设备权限，再重试连接原电脑。配对仍保留，无需重新粘贴凭证。'
      : pairingSecurityIssue
      ? '原电脑配对仍保留。请核对电脑授权和证书后重试；不会自动更换身份。'
      : phoneConnection['selected'] == false &&
            phoneConnection['recovering'] != true &&
            phoneConnection['running'] == true
      ? '配对已保存。在原电脑服务器模式中选择这台手机即可接入；待连接时不会开启麦克风。'
      : '配对已保存。原电脑或网络暂时不可达，正在恢复连接，无需重新粘贴凭证。';
  final bool _remoteSupported;
  final SumoerApi Function(Uri, String, String?, int?)? _apiFactory;
  int _connectionEpoch = 0;
  SumoerApi _newApi(Uri uri, String token, String? pin, int? port) =>
      _apiFactory?.call(uri, token, pin, port) ??
      SumoerApi(
        origin: uri,
        token: token,
        certificateSha256: pin,
        tunnelPort: port,
        allowLoopbackHttp: Platform.isWindows,
      );

  String _connectionFailure(Object failure, String phase) {
    final detail =
        failure is SumoerApiException &&
            (failure.statusCode == 401 || failure.statusCode == 403)
        ? '原电脑暂未授权此设备，请在服务器模式核对选中的手机'
        : failure is CertificatePinException
        ? '电脑证书指纹不符，请核对原电脑；未降低安全校验'
        : failure is HandshakeException || failure is TlsException
        ? '安全连接握手中断，配对已保留，正在等待通道恢复'
        : failure is TimeoutException
        ? '等待超时，请检查电脑与手机网络'
        : failure is PlatformException
        ? switch (failure.code) {
            'pairing_busy' => '当前连接仍在使用，已保留原连接；可先断开连接再更换电脑',
            'unauthorized' => '配对身份验证未通过，请核对电脑选择的手机',
            'pairing_corrupt' || 'pairing_storage' => '已保留原电脑配对，但无法读取保存状态；请重试',
            'tls' => '电脑证书校验失败；未降低安全校验',
            'timeout' => '等待电脑响应超时，请检查连接通道',
            'cancelled' => '本次连接已取消',
            _ => '远程组件未能准备好，原连接已保留；请检查组件或配对占用',
          }
        : failure is ArgumentError || failure is FormatException
        ? '连接参数无效，请重新复制完整凭证'
        : '服务暂时不可达，请确认电脑服务器模式与两端网络';
    return '$phase：$detail';
  }

  bool _securityFailure(Object failure) =>
      failure is CertificatePinException ||
      (failure is SumoerApiException &&
          (failure.statusCode == 401 || failure.statusCode == 403));
  bool _connectionBusy() {
    if (connecting) {
      error = '正在连接服务，请等待本次连接结束';
    } else if (sending) {
      error = '正在发送消息，请等待回复结束或停止回复后再更换连接';
    } else {
      return false;
    }
    update();
    return true;
  }

  Map<String, dynamic>? _remoteConfig;
  Map<String, dynamic> lanHost = {};
  bool serverStatusStale = false;
  bool modeChanging = false;
  String? _certificateSha256;
  bool get hosting => lanHost['enabled'] == true;
  bool get localDesktop =>
      Platform.isWindows &&
      _api?.origin.scheme == 'http' &&
      const ['localhost', '127.0.0.1', '::1'].contains(_api?.origin.host);
  Map<String, dynamic>? health;
  List<Map<String, dynamic>> messages = [],
      memories = [],
      dreams = [],
      history = [];
  String? error, sessionId;
  String origin = '', stage = '', callState = 'closed', persona = '';
  bool connecting = false,
      sending = false,
      loading = false,
      sleepMode = true,
      autoEnd = true;
  String interruptionSensitivity = 'sensitive';
  int autoEndMinutes = 10;
  int recoveryWindowSeconds = 120, recoveryCacheMiB = 32;
  int contextRounds = 50, startedAt = 0;
  double speechVolume = 1.0;
  double? _pendingSpeechVolume;
  int _speechVolumeRequest = 0;
  Future<void> _speechVolumeWrite = Future<void>.value();
  double level = 0;
  bool captureSuspended = false;
  final audioLevel = ValueNotifier<double>(0);
  int historyTotal = 0;
  int? historyCursor;
  bool historyMore = false;
  Map<String, dynamic> cues = {
    'enabled': true,
    'readyEnabled': true,
    'endEnabled': true,
    'volume': 0.85,
    'searchEnabled': true,
    'searchVolume': 0.45,
  };
  bool get connected => health != null && !offlineMemoryMode;
  String get currentServiceLabel => offlineMemoryMode
      ? '离线保全副本 · 只读'
      : connected
      ? '${localDesktop ? '旧本机兼容服务' : '服务器'} · $origin'
      : '未连接服务器';
  bool get calling => callState != 'closed';
  SumoerApi get api => _api ?? (throw StateError('请先连接服务'));
  SumoerApi? get connectedApi => connected ? _api : null;
  void update() {
    if (!_disposed) notifyListeners();
  }

  String _startupPhase = 'created';
  String? _startupErrorCode;
  String? _startupInitialErrorCode;
  String _preferencesRead = 'not_started';
  int? _preferencesKeyCount;
  String? _savedSelector;
  bool? _hasSavedAddress, _hasSavedToken;
  final Completer<void> _startupFinished = Completer<void>();

  Future<void> get startupFinished => _startupFinished.future;

  void _recordStartupConnectionRecovery() {
    if (connected && _startupErrorCode == 'connection_failed') {
      _startupInitialErrorCode ??= _startupErrorCode;
      _startupErrorCode = null;
      if (_startupFinished.isCompleted) _startupPhase = 'ready';
    }
  }

  /// Deliberate whitelist: no messages, credentials, owner prompt or raw errors.
  Map<String, dynamic> get agentSummary => {
    'startup': {
      'phase': !_startupFinished.isCompleted
          ? 'initializing'
          : _startupErrorCode == null
          ? 'ready'
          : 'failed',
      'stage': _startupPhase,
      'complete': _startupFinished.isCompleted,
      'errorCode': _startupErrorCode,
      'initialErrorCode': _startupInitialErrorCode,
      'preferences': {
        'read': _preferencesRead,
        'keyCount': _preferencesKeyCount,
        'hasSavedAddress': _hasSavedAddress,
        'hasSavedToken': _hasSavedToken,
        'selector': _savedSelector,
      },
    },
    'connected': connected,
    'calling': calling,
    'sending': sending,
    'serverVersion': health?['appVersion'] is String
        ? health!['appVersion']
        : health?['version'] is String
        ? health!['version']
        : null,
    'dataIdentity': health?['dataIdentity'] is String
        ? health!['dataIdentity']
        : (health?['instance'] is Map &&
                  health!['instance']['dataIdentity'] is String
              ? health!['instance']['dataIdentity']
              : null),
    'history': {'total': historyTotal, 'loaded': history.length},
    'memories': {'loaded': memories.length},
    'recovery': {
      'windowSeconds': recoveryWindowSeconds,
      'cacheMiB': recoveryCacheMiB,
      'captureSuspended': captureSuspended,
      'text': _chatJournal.summary,
      'voice': _voice is WindowsCall
          ? _voice.agentSummary
          : {'available': _voice != null, 'state': callState},
    },
  };

  void recordStartupFailure() {
    _startupPhase = 'failed';
    _startupErrorCode = 'bootstrap_failed';
    if (!_startupFinished.isCompleted) _startupFinished.complete();
  }

  Future<void> initialize({List<String> args = const []}) async {
    _startupPhase = 'voice_restore';
    _startupArgs = List.of(args);
    _manualConnection = true;
    // Native background state is independent of preferences and HTTP health.
    // Restore hang-up controls before any network operation can wait or fail.
    try {
      final status = await _voice?.attach().timeout(const Duration(seconds: 5));
      if (status != null) {
        if (status['pendingRecoveryMetadata'] is Map) {
          _pendingRecoveryVoice = Map<String, dynamic>.from(
            status['pendingRecoveryMetadata'] as Map,
          );
        }
        _onVoice({'event': 'state', ...status});
      }
    } catch (_) {
      _startupErrorCode = 'voice_restore_failed';
      error = '通话状态恢复失败，请通过通话通知挂断后重试';
      update();
    }
    try {
      _startupPhase = 'preferences';
      _preferencesRead = 'reading';
      _prefs = await SharedPreferences.getInstance();
      // A native background service or upgrade can leave this isolate's cache
      // older than the preserved pairing file. Read the authoritative backend
      // before deciding that this is a first-run, unpaired installation.
      await _prefs!.reload();
      _preferencesRead = 'ok';
      _preferencesKeyCount = _prefs!.getKeys().length;
      final selector = _prefs!.getString('currentConnection');
      _savedSelector = const ['manualHttps', 'computer'].contains(selector)
          ? selector
          : selector == null
          ? null
          : 'other';
      // Daily startup never selects the legacy computer route. Keep encrypted
      // pairing and old selection metadata intact for explicit compatibility.
      _manualConnection = true;
      if (Platform.isWindows) {
        _backupUserDataRoot = LocalBackend.resolveUserDataDirectory(
          args,
          Platform.environment,
        );
        // The directory selects preservation storage, never connection authority.
        // Legacy restoredMemoryProfile remains untouched for recovery evidence.
      }
      await loadPhoneCallLayout();
      await loadMemorySort();
      if (!calling) {
        contextRounds = (_prefs?.getInt('contextRounds') ?? 50).clamp(1, 500);
        sleepMode = _prefs?.getBool('sleepMode') ?? true;
        autoEnd = _prefs?.getBool('autoEnd') ?? true;
        interruptionSensitivity = VoicePreferences.sensitivity(
          _prefs?.get('interruptionSensitivity'),
        );
        autoEndMinutes = VoicePreferences.minutes(
          _prefs?.get('autoEndMinutes'),
        );
        speechVolume = VoicePreferences.volume(_prefs?.get('speechVolume'));
        recoveryWindowSeconds = RecoveryPreferences.window(
          _prefs?.get('recoveryWindowSeconds'),
        );
        recoveryCacheMiB = RecoveryPreferences.cache(
          _prefs?.get('recoveryCacheMiB'),
        );
        final saved = _prefs?.getString('voiceCues');
        if (saved != null) {
          try {
            cues.addAll(Map<String, dynamic>.from(jsonDecode(saved) as Map));
          } catch (_) {
            // A damaged optional preference must not block saved credentials.
            // Keep defaults in memory and preserve the original for recovery.
          }
        }
      }
      // Observe pairing availability without restoring, selecting or deleting it.
      // Delayed native events cannot replace the daily server connection.
      if (_remoteSupported) {
        try {
          final state = await _automatic.snapshot().timeout(
            const Duration(seconds: 3),
          );
          hasSavedPairing = state['hasPairing'] == true;
        } catch (_) {
          // Old pairing storage cannot block the shared HTTPS server.
        }
      }
      _startupPhase = 'credentials';
      final savedOrigin = await _secure.read(key: 'origin') ?? '';
      _hasSavedAddress = savedOrigin.trim().isNotEmpty;
      origin = savedOrigin;
      update();
      final token = await _secure.read(key: 'access');
      _hasSavedToken = token != null && token.trim().isNotEmpty;
      final savedPin = await _secure.read(key: 'certificateSha256');
      final remoteCredential = await _secure.read(key: 'remoteCredential');
      final selectedManual =
          _prefs?.getString('currentConnection') == 'manualHttps';
      final savedHttps =
          Uri.tryParse(savedOrigin)?.scheme == 'https' &&
          token != null &&
          token.trim().isNotEmpty;
      if (savedHttps &&
          (selectedManual ||
              remoteCredential == null ||
              remoteCredential.isEmpty)) {
        _startupPhase = 'connecting';
        await connect(
          savedOrigin,
          token,
          persist: false,
          restoreActive: true,
          certificateSha256: savedPin == null || savedPin.isEmpty
              ? null
              : savedPin,
        );
      } else {
        origin = '';
        error = '尚未连接服务器；请使用电脑和手机共用的服务器连接。旧本机资料和完整副本仍保留。';
        update();
      }
      if (!connected) {
        _startupErrorCode ??= savedHttps
            ? 'connection_failed'
            : 'saved_connection_unavailable';
      }
      _startupPhase = 'preservation';
      // Local preservation is a fallback view, never a prerequisite for the
      // authoritative server. Slow disk/journal reads cannot hide saved HTTPS
      // credentials or prevent the first connection attempt.
      if (!connected && !_disposed) await _loadOfflineMemoryBackup();
      if (_disposed) return;
      _refresh = Timer.periodic(const Duration(seconds: 5), (_) {
        if (connected && !loading) {
          if (!calling && !sending) unawaited(resumePendingChat());
          unawaited(refreshPersona());
          unawaited(refreshDreams());
          if (localDesktop && !modeChanging) unawaited(refreshLanHost());
        }
      });
    } catch (e) {
      if (_preferencesRead == 'reading') _preferencesRead = 'failed';
      _startupErrorCode = switch (_startupPhase) {
        'preferences' => 'preferences_read_failed',
        'credentials' => 'credentials_read_failed',
        _ => 'initialization_failed',
      };
      error = '$e';
      update();
    } finally {
      _startupInitialErrorCode ??= _startupErrorCode;
      _startupPhase = _startupErrorCode == null ? 'ready' : 'degraded';
      if (!_startupFinished.isCompleted) _startupFinished.complete();
    }
  }

  Future<bool> restartLocalBackend() async {
    if (!Platform.isWindows ||
        localStartupState == 'starting' ||
        calling ||
        sending) {
      return false;
    }
    localStartupState = 'starting';
    error = null;
    update();
    try {
      final local = await _local.start(_startupArgs);
      if (local == null) throw StateError('安装缺少本机服务组件，请使用完整安装版或便携版');
      final success = await connect(
        '${local['serviceUrl']}',
        '${local['accessToken']}',
        persist: false,
      );
      if (!success) throw StateError(error ?? '本机服务尚未连接成功');
      localStartupState = 'ready';
      return true;
    } catch (failure) {
      localStartupState = 'failed';
      error = failure is StateError
          ? failure.message.toString()
          : '本机服务启动失败，请检查安装组件、数据和端口后重试';
      return false;
    } finally {
      update();
    }
  }

  Future<bool> connect(
    String address,
    String token, {
    bool persist = true,
    bool restoreActive = false,
    String? certificateSha256,
    int? tunnelPort,
    String? remoteCredential,
    Map<String, dynamic>? remoteConfig,
  }) {
    if (_connectionBusy()) return Future.value(false);
    return _connect(
      address,
      token,
      persist: persist,
      restoreActive: restoreActive,
      certificateSha256: certificateSha256,
      tunnelPort: tunnelPort,
      remoteCredential: remoteCredential,
      remoteConfig: remoteConfig,
      manualSelection:
          remoteCredential == null &&
          tunnelPort == null &&
          Uri.tryParse(address.trim())?.scheme == 'https',
    );
  }

  Future<bool> _connect(
    String address,
    String token, {
    bool persist = true,
    bool restoreActive = false,
    String? certificateSha256,
    int? tunnelPort,
    String? remoteCredential,
    Map<String, dynamic>? remoteConfig,
    bool manualSelection = false,
    bool computerSelection = false,
  }) async {
    final liveUrl = Uri.tryParse('${_activeVoiceConfig['url'] ?? ''}');
    final nextOrigin = Uri.tryParse(address.trim());
    final sameActiveOrigin =
        restoreActive &&
        liveUrl != null &&
        nextOrigin != null &&
        liveUrl.host == nextOrigin.host &&
        liveUrl.port == nextOrigin.port &&
        (liveUrl.scheme == 'wss' ? 'https' : 'http') == nextOrigin.scheme;
    if ((calling && !sameActiveOrigin) || sending) {
      error = sending ? '正在发送消息，请先等待或停止回复' : '请先结束当前通话，再更换连接';
      update();
      return false;
    }
    connecting = true;
    error = null;
    update();
    SumoerApi? candidate;
    final epoch = ++_connectionEpoch;
    _lastConnectionSecurityFailure = false;
    try {
      candidate = _newApi(
        Uri.parse(address.trim()),
        token.trim(),
        certificateSha256,
        tunnelPort,
      );
      // Local readiness must not wait for a cloud embedding probe. Detailed
      // dependency health is separate from a reachable authenticated service.
      final next = await candidate.connection();
      if (_disposed || epoch != _connectionEpoch) return false;
      if (persist) {
        await _secure.write(key: 'origin', value: address.trim());
        await _secure.write(key: 'access', value: token.trim());
        await _secure.write(
          key: 'certificateSha256',
          value: certificateSha256 ?? '',
        );
        await _secure.write(
          key: 'remoteCredential',
          value: remoteCredential ?? '',
        );
        if (manualSelection) {
          _prefs ??= await SharedPreferences.getInstance();
          if (!await _prefs!.setString('currentConnection', 'manualHttps')) {
            throw StateError('连接选择保存失败');
          }
        }
      }
      if (computerSelection) {
        _prefs ??= await SharedPreferences.getInstance();
        if (!await _prefs!.setString('currentConnection', 'computer')) {
          throw StateError('连接选择保存失败');
        }
      }
      if (_disposed || epoch != _connectionEpoch) return false;
      if (computerSelection) _manualConnection = false;
      if (manualSelection) {
        _manualConnection = true;
        ++_pairingEpoch;
        _cancelPairingRetry();
        _pairingRestore = null;
        connectionSleeping = false;
      }
      final old = _api;
      // Do not display data from the previous endpoint under the new service.
      history = [];
      messages = [];
      memories = [];
      historyTotal = 0;
      historyCursor = null;
      historyMore = false;
      persona = '';
      _onlinePersona = null;
      _personaApi = null;
      _personaSource = null;
      _invalidatePersonaReads();
      if (health?['dataIdentity'] != next['dataIdentity'] ||
          old?.origin != candidate.origin) {
        dreams = [];
        dreamsError = null;
      }
      _api = candidate;
      candidate = null;
      health = next;
      offlineMemoryMode = false;
      origin = address.trim();
      _certificateSha256 = certificateSha256;
      _remoteConfig = remoteConfig;
      old?.close();
      await _attachMemoryBackup(next, _api!);
      if (Platform.isAndroid && remoteConfig == null && !calling) {
        await _remote.release();
      }
      await refreshAll();
      _recordStartupConnectionRecovery();
      _blockedChatScope = null;
      unawaited(resumePendingChat());
      if (localDesktop) await refreshLanHost();
      return true;
    } catch (e) {
      if (_disposed || epoch != _connectionEpoch) return false;
      _lastConnectionSecurityFailure = _pairingSecurityFailure(e);
      error = _connectionFailure(e, '服务验证失败');
      return false;
    } finally {
      candidate?.close();
      if (!_disposed && epoch == _connectionEpoch) {
        connecting = false;
        update();
        if (connected) unawaited(_restoreInterruptedVoice());
      }
    }
  }

  Future<bool> connectCredential(String value) async {
    if (value.trim().startsWith(ConnectionCredential.prefix)) {
      return connectAutomaticCredential(value.trim());
    }
    if (value.trim().startsWith(RemoteCredential.prefix)) {
      return connectRemoteCredential(value.trim());
    }
    try {
      final credential = LanCredential.parse(value.trim());
      return await connect(
        credential.origin.toString(),
        credential.token,
        certificateSha256: credential.certificateSha256,
      );
    } catch (_) {
      error = '连接凭证无效，请从电脑的服务器模式重新复制完整凭证';
      update();
      return false;
    }
  }

  Future<bool> connectAutomaticCredential(
    String raw, {
    bool persist = true,
    bool restoreActive = false,
  }) async {
    if (_connectionBusy()) return false;
    if (calling && !restoreActive) {
      error = '请先结束当前通话，再更换连接';
      update();
      return false;
    }
    connecting = true;
    error = null;
    update();
    final pairingEpoch = ++_pairingEpoch;
    final previousManualSelection = _manualConnection;
    var selectedComputer = false;
    try {
      if (!_remoteSupported) throw PlatformException(code: 'unsupported');
      final credential = ConnectionCredential.parse(raw);
      final state = await _automatic.prepare(credential);
      if (_disposed || pairingEpoch != _pairingEpoch) return false;
      pairingSecurityIssue = false;
      pairingStorageIssue = false;
      pairingPermissionIssue = false;
      _acceptPairingState({
        'hasPairing': true,
        'origin': credential.origin.toString(),
        'certificateSha256': credential.certificateSha256,
        ...state,
      });
      connectionSleeping = false;
      // Native encrypted state has already persisted identity and latest routes.
      // Do not write a second stale raw credential as the recovery authority.
      _manualConnection = false;
      final attached = await _attachPairing(
        phoneConnection,
        pairingEpoch,
        restoreActive: restoreActive,
      );
      if (attached) {
        if (persist) {
          _prefs ??= await SharedPreferences.getInstance();
          if (!await _prefs!.setString('currentConnection', 'computer')) {
            throw StateError('连接选择保存失败');
          }
        }
        selectedComputer = true;
      }
      return attached;
    } catch (failure) {
      if (_disposed || pairingEpoch != _pairingEpoch) return false;
      _recordPairingFailure(failure);
      error =
          failure is PlatformException && failure.code == 'bluetooth_permission'
          ? '请允许附近设备权限，以便使用已配对的电脑蓝牙'
          : _connectionFailure(failure, '自动连接失败');
      return false;
    } finally {
      if (!selectedComputer) _manualConnection = previousManualSelection;
      if (!_disposed && pairingEpoch == _pairingEpoch) {
        connecting = false;
        update();
      }
    }
  }

  bool _pairingSecurityFailure(Object failure) =>
      _securityFailure(failure) ||
      (failure is PlatformException &&
          {
            'unauthorized',
            'tls',
            'pin_mismatch',
            'revoked',
            'security',
          }.contains(failure.code));

  void _recordPairingFailure(Object failure) {
    pairingSecurityIssue =
        pairingSecurityIssue || _pairingSecurityFailure(failure);
    pairingStorageIssue =
        pairingStorageIssue ||
        (failure is PlatformException &&
            {'pairing_corrupt', 'pairing_storage'}.contains(failure.code));
    pairingPermissionIssue =
        pairingPermissionIssue ||
        (failure is PlatformException &&
            failure.code == 'bluetooth_permission');
  }

  void _acceptPairingState(Map<String, dynamic> state) {
    if (state['hasPairing'] == true) hasSavedPairing = true;
    phoneConnection = {...phoneConnection, ...state};
    final savedOrigin = state['origin'];
    if (savedOrigin is String) origin = savedOrigin;
    if (state['suspended'] == true) connectionSleeping = true;
    if ({'pairing_corrupt', 'pairing_storage'}.contains(state['reason'])) {
      pairingStorageIssue = true;
    }
    if (state['reason'] == 'bluetooth_permission') {
      pairingPermissionIssue = true;
    }
    if ({
      'unauthorized',
      'tls',
      'pin_mismatch',
      'revoked',
      'security',
    }.contains(state['reason'])) {
      pairingSecurityIssue = true;
    }
  }

  void _detachPairingApi() {
    ++_connectionEpoch;
    _api?.close();
    _api = null;
    health = null;
  }

  Future<bool> _attachPairing(
    Map<String, dynamic> state,
    int epoch, {
    bool restoreActive = false,
  }) async {
    if (_disposed || epoch != _pairingEpoch || connectionSleeping) return false;
    if (state['selected'] != true) {
      if (_manualConnection) return false;
      _detachPairingApi();
      return true;
    }
    if (state['deviceKey'] is! String ||
        state['localPort'] is! int ||
        state['origin'] is! String ||
        state['certificateSha256'] is! String) {
      throw StateError('连接尚未就绪，正在等待电脑');
    }
    final result = await _connect(
      state['origin'] as String,
      state['deviceKey'] as String,
      certificateSha256: state['certificateSha256'] as String,
      tunnelPort: state['localPort'] as int,
      persist: false,
      restoreActive: restoreActive,
      computerSelection: _selectingComputer,
    );
    if (!_disposed && epoch == _pairingEpoch) {
      // An authenticated HTTP failure must not turn a saved pairing into the
      // first-run paste screen or trigger an automatic identity replacement.
      pairingSecurityIssue =
          pairingSecurityIssue || _lastConnectionSecurityFailure;
      if (!result && !pairingSecurityIssue) {
        phoneConnection = {...phoneConnection, 'recovering': true};
      }
    }
    return result;
  }

  void _onConnectionState(Map<String, dynamic> state) {
    if (_disposed || _manualConnection) return;
    if (state['reason'] == 'silence' || state['reason'] == 'stop') {
      _acceptPairingState(state);
      _disconnectForSleep(nativeOwnsStop: true);
    } else if (connectionSleeping) {
      return; // Late native route events cannot wake a stopped connection.
    } else {
      _acceptPairingState(state);
      if (hasSavedPairing &&
          (state['selected'] == false || state['running'] == false)) {
        _detachPairingApi();
      } else if (state['selected'] == true &&
          !connected &&
          !connecting &&
          !_pairingNeedsAttention &&
          hasSavedPairing) {
        unawaited(_recoverPhoneConnection(selectedRead: true));
      }
    }
    update();
  }

  void _disconnectForSleep({bool nativeOwnsStop = false}) {
    connectionSleeping = true;
    ++_pairingEpoch;
    _cancelPairingRetry();
    _pairingRestore = null;
    connecting = false;
    ++_connectionEpoch;
    ++_callAttempt;
    _api?.close();
    _api = null;
    health = null;
    phoneConnection = {...phoneConnection, 'running': false, 'selected': false};
    if (Platform.isAndroid && !nativeOwnsStop) {
      unawaited(_automatic.stop().catchError((_) {}));
      unawaited(_remote.release().catchError((_) {}));
    }
  }

  Future<void> resumePhoneConnection() async {
    if (_disposed || calling || sending || connecting) return;
    final previousOrigin = origin;
    final previousSleeping = connectionSleeping;
    _selectingComputer = true;
    try {
      await _recoverPhoneConnection();
    } finally {
      _selectingComputer = false;
      if (_manualConnection) {
        origin = previousOrigin;
        connectionSleeping = previousSleeping;
      }
    }
  }

  Future<void> _recoverPhoneConnection({bool selectedRead = false}) async {
    if (_disposed ||
        (_manualConnection && !_selectingComputer) ||
        (!selectedRead && !_foreground) ||
        !_remoteSupported ||
        sending ||
        (selectedRead && connectionSleeping)) {
      return;
    }
    if (_pairingRestore != null) return _pairingRestore;
    if (connecting) return;
    final epoch = ++_pairingEpoch;
    final work = _restorePhoneConnection(epoch, selectedRead: selectedRead);
    _pairingRestore = work;
    try {
      await work;
    } finally {
      if (identical(_pairingRestore, work)) _pairingRestore = null;
    }
  }

  Future<void> _restorePhoneConnection(
    int epoch, {
    required bool selectedRead,
  }) async {
    connecting = true;
    error = null;
    update();
    try {
      var state = await _automatic.snapshot();
      if (_disposed ||
          epoch != _pairingEpoch ||
          (!selectedRead && !_foreground)) {
        return;
      }
      if (state['hasPairing'] != true) return;
      _acceptPairingState(state);
      // Selected snapshots deliberately contain no secret. Restore fetches an
      // attach credential or starts a stopped transport from native latest state.
      if (!selectedRead &&
          (state['selected'] == true ||
              state['running'] != true ||
              state['suspended'] == true ||
              phoneConnection['deviceKey'] is! String)) {
        state = await _automatic.restore();
        if (_disposed || epoch != _pairingEpoch || !_foreground) return;
        connectionSleeping = false;
        pairingSecurityIssue = false;
        pairingStorageIssue = false;
        pairingPermissionIssue = false;
        _acceptPairingState(state);
      }
      if (!connectionSleeping && !_pairingNeedsAttention) {
        var attached = await _attachPairing(
          phoneConnection,
          epoch,
          restoreActive: true,
        );
        // Transport retries live exclusively in native. These two bounded
        // reads only bridge a selected route whose HTTP service is still warming.
        for (final delay in [200, 600]) {
          if (attached ||
              _pairingNeedsAttention ||
              state['selected'] != true ||
              connectionSleeping ||
              _disposed ||
              epoch != _pairingEpoch ||
              !_foreground) {
            break;
          }
          _pairingRetryWait = Completer<void>();
          _pairingRetryTimer = Timer(Duration(milliseconds: delay), () {
            _pairingRetryWait?.complete();
            _pairingRetryWait = null;
          });
          await _pairingRetryWait!.future;
          if (_disposed ||
              epoch != _pairingEpoch ||
              !_foreground ||
              connectionSleeping) {
            return;
          }
          state = await _automatic.snapshot();
          if (_disposed ||
              epoch != _pairingEpoch ||
              !_foreground ||
              connectionSleeping ||
              state['selected'] != true) {
            return;
          }
          _acceptPairingState(state);
          attached = await _attachPairing(
            phoneConnection,
            epoch,
            restoreActive: true,
          );
        }
      }
    } catch (failure) {
      if (_disposed || epoch != _pairingEpoch) return;
      _recordPairingFailure(failure);
      error =
          failure is PlatformException && failure.code == 'bluetooth_permission'
          ? '请允许附近设备权限，以便恢复原电脑连接'
          : _connectionFailure(failure, '恢复电脑连接失败');
    } finally {
      if (!_disposed && epoch == _pairingEpoch) {
        connecting = false;
        update();
      }
    }
  }

  void setPhoneForeground(bool foreground) {
    _foreground = foreground;
    if (!foreground) _cancelPairingRetry();
  }

  void _cancelPairingRetry() {
    _pairingRetryTimer?.cancel();
    _pairingRetryTimer = null;
    _pairingRetryWait?.complete();
    _pairingRetryWait = null;
  }

  Future<void>? _foregroundRecovery;
  Future<void> resumeForegroundConnection() {
    if (_disposed) return Future.value();
    _foreground = true;
    return _foregroundRecovery ??= _resumeForegroundConnection().whenComplete(
      () {
        _foregroundRecovery = null;
      },
    );
  }

  Future<void> _resumeForegroundConnection() async {
    // The cold bootstrap owns preference/credential restoration and its first
    // connection. A resumed lifecycle event must not open a second connection
    // or invalidate that attempt while native attach is still pending.
    if (_startupPhase != 'created' && !_startupFinished.isCompleted) {
      await startupFinished;
    }
    if (_disposed || !_foreground) return;
    // Attach observes the existing native service; it never starts the mic.
    final beforeVoiceEpoch = _connectionEpoch;
    try {
      final status = await _voice?.attach().timeout(const Duration(seconds: 5));
      if (_disposed || beforeVoiceEpoch != _connectionEpoch) return;
      if (status != null && status['state'] != null) {
        _onVoice({'event': 'state', ...status});
      }
    } catch (_) {
      if (_disposed) return;
      error = '通话状态暂时无法确认，请稍后重试';
      update();
    }
    if (_disposed || !_foreground || connecting || sending) return;
    if (!_manualConnection && hasSavedPairing) {
      if (!_pairingNeedsAttention && (!connected || connectionSleeping)) {
        await _recoverPhoneConnection();
        return;
      }
    }
    final service = _api;
    final epoch = _connectionEpoch;
    bool current() =>
        !_disposed &&
        _foreground &&
        epoch == _connectionEpoch &&
        identical(service, _api);
    if (service != null) {
      for (var attempt = 0; attempt < 3 && current(); attempt++) {
        try {
          final next = await service.connection().timeout(
            const Duration(seconds: 12),
          );
          if (!current()) return;
          health = next;
          connectionSleeping = false;
          error = null;
          await refreshAll();
          _recordStartupConnectionRecovery();
          return;
        } catch (failure) {
          if (!current()) return;
          health = null;
          error = '服务器暂时无法连接，请检查网络后重试';
          update();
          if (_securityFailure(failure) || attempt == 2) return;
          await Future<void>.delayed(
            Duration(milliseconds: 500 * (attempt + 1)),
          );
        }
      }
      return;
    }
    // Silence expiry deliberately closes HTTP too. Recover the same saved
    // HTTPS endpoint without changing pairing or automatically starting a call.
    try {
      final address = await _secure.read(key: 'origin');
      final token = await _secure.read(key: 'access');
      final pin = await _secure.read(key: 'certificateSha256');
      if (!current() || connecting || sending) return;
      if (address == null ||
          Uri.tryParse(address)?.scheme != 'https' ||
          token == null ||
          token.trim().isEmpty) {
        return;
      }
      var expectedEpoch = epoch;
      for (var attempt = 0; attempt < 3; attempt++) {
        if (_disposed ||
            !_foreground ||
            _connectionEpoch != expectedEpoch ||
            connecting ||
            sending) {
          return;
        }
        final success = await connect(
          address,
          token,
          persist: false,
          restoreActive: true,
          certificateSha256: pin == null || pin.isEmpty ? null : pin,
        );
        expectedEpoch++;
        if (_disposed ||
            _connectionEpoch != expectedEpoch ||
            success ||
            _lastConnectionSecurityFailure) {
          return;
        }
        if (attempt < 2) {
          await Future<void>.delayed(
            Duration(milliseconds: 500 * (attempt + 1)),
          );
        }
      }
    } catch (_) {
      if (current()) {
        error = '已保存的服务器连接暂时无法恢复，请重试';
        update();
      }
    }
  }

  bool usageOpening = false;
  Future<bool> openUsageDashboard(Future<bool> Function(Uri) launch) async {
    if (_disposed || usageOpening) return false;
    usageOpening = true;
    update();
    try {
      if (!connected) await resumeForegroundConnection();
      if (_disposed || !connected) throw StateError('connection unavailable');
      final service = api;
      final epoch = _connectionEpoch;
      final response = await service
          .request('/api/usage/open', method: 'POST', body: {})
          .timeout(const Duration(seconds: 12));
      if (_disposed || epoch != _connectionEpoch || !identical(service, _api)) {
        return false;
      }
      final ticket = response['ticket'];
      final expires = DateTime.tryParse('${response['expiresAt'] ?? ''}');
      if (ticket is! String ||
          ticket.isEmpty ||
          ticket.length > 2048 ||
          expires == null ||
          !expires.isAfter(DateTime.now())) {
        throw StateError('invalid ticket');
      }
      // Construct from the authenticated connection, never a server-supplied URL.
      final target = service.origin.replace(
        path: '/usage/',
        fragment: 'ticket=${Uri.encodeComponent(ticket)}',
      );
      if (target.origin != service.origin.origin || !await launch(target)) {
        throw StateError('browser unavailable');
      }
      return true;
    } catch (_) {
      if (!_disposed) {
        error = '费用看板暂时无法打开，请检查服务器连接后重试';
        update();
      }
      return false;
    } finally {
      usageOpening = false;
      update();
    }
  }

  Future<void> stopPhoneConnection() async {
    if (calling || sending) return;
    _disconnectForSleep(nativeOwnsStop: true);
    update();
    await _automatic.stop();
  }

  Future<void> selectPhone(String id) async {
    if (!hosting || modeChanging) return;
    modeChanging = true;
    error = null;
    update();
    try {
      await api.request(
        '/api/lan-host/devices/select',
        method: 'POST',
        body: {'id': id},
      );
    } catch (failure) {
      error = _connectionFailure(failure, '连接手机失败');
    } finally {
      modeChanging = false;
      await refreshLanHost();
      update();
    }
  }

  Future<Map<String, dynamic>> _prepareBluetoothHost(
    Map<String, dynamic> status,
  ) async {
    if (!Platform.isWindows) return status;
    if (status['enabled'] != true) {
      if (_bluetoothHost.state != null) await _bluetoothHost.stop();
      return status;
    }
    if (_bluetoothHost.boundPort != status['port']) {
      if (_bluetoothHost.state != null) await _bluetoothHost.stop();
      try {
        await _bluetoothHost.start(status['port'] as int);
      } catch (_) {
        return {
          ...status,
          'bluetooth': {'ready': false},
        };
      }
    }
    return _bluetoothHost.augment(status);
  }

  Future<bool> connectRemoteCredential(
    String raw, {
    bool persist = true,
    bool restoreActive = false,
  }) async {
    if (_connectionBusy()) return false;
    if (!restoreActive && calling) {
      error = '请先结束当前通话，再更换连接';
      update();
      return false;
    }
    RemoteCredential credential;
    try {
      credential = RemoteCredential.parse(raw);
    } catch (_) {
      error = '跨网络连接凭证无效，请从电脑重新复制完整凭证';
      update();
      return false;
    }
    connecting = true;
    error = null;
    update();
    var phase = '局域网验证';
    var prepared = false;
    final hadRemote = _remoteConfig != null;
    final epoch = ++_connectionEpoch;
    bool current() => !_disposed && epoch == _connectionEpoch;
    try {
      final live = Uri.tryParse('${_activeVoiceConfig['url'] ?? ''}');
      // Retain an active native call's endpoint; route changes happen between calls.
      for (final address in credential.lanOrigins) {
        final uri = Uri.parse(address);
        if (calling && (live?.host != uri.host || live?.port != uri.port)) {
          continue;
        }
        final probe = _newApi(
          uri,
          credential.token,
          credential.certificateSha256,
          null,
        );
        bool reachable = false;
        try {
          reachable =
              (await probe.connection().timeout(
                const Duration(milliseconds: 900),
              ))['ok'] ==
              true;
        } catch (failure) {
          if (_securityFailure(failure)) rethrow;
        } finally {
          probe.close();
        }
        if (!current()) return false;
        if (reachable) {
          return await _connect(
            address,
            credential.token,
            persist: persist,
            restoreActive: restoreActive,
            certificateSha256: credential.certificateSha256,
            remoteCredential: raw,
          );
        }
      }
      phase = '远程组件准备';
      if (!_remoteSupported) throw PlatformException(code: 'unsupported');
      final port = await _remote.prepare(credential);
      prepared = true;
      if (!current()) {
        if (!hadRemote) await _remote.release();
        return false;
      }
      phase = '远程服务验证';
      // A bound local forward is ready before peer discovery/NAT traversal.
      // Retry only the read-only identity probe, never a chat or memory write.
      final deadline = DateTime.now().add(const Duration(seconds: 35));
      bool peerReady = false;
      while (current() && DateTime.now().isBefore(deadline)) {
        final probe = _newApi(
          credential.origin,
          credential.token,
          credential.certificateSha256,
          port,
        );
        try {
          peerReady =
              (await probe.connection().timeout(
                const Duration(seconds: 3),
              ))['ok'] ==
              true;
        } catch (failure) {
          if (_securityFailure(failure)) rethrow;
        } finally {
          probe.close();
        }
        if (peerReady) break;
        await Future<void>.delayed(const Duration(milliseconds: 500));
      }
      if (!current()) return false;
      if (!peerReady) throw TimeoutException('peer discovery');
      final success = await _connect(
        credential.origin.toString(),
        credential.token,
        persist: persist,
        restoreActive: restoreActive,
        certificateSha256: credential.certificateSha256,
        tunnelPort: port,
        remoteCredential: raw,
        remoteConfig: credential.nativeConfig,
      );
      if (!success && prepared && !hadRemote && !calling) {
        await _remote.release();
      }
      return success;
    } catch (failure) {
      if (prepared && !hadRemote && !calling) {
        await _remote.release().catchError((_) {});
      }
      error = _connectionFailure(failure, phase);
      return false;
    } finally {
      connecting = false;
      update();
    }
  }

  Future<void> refreshLanHost() => _lanRefreshing ??= _refreshLanHost()
      .whenComplete(() => _lanRefreshing = null);

  Future<void> _refreshLanHost() async {
    if (!localDesktop || modeChanging) return;
    final service = api;
    final epoch = _lanRefreshEpoch;
    bool current() =>
        !_disposed &&
        !modeChanging &&
        epoch == _lanRefreshEpoch &&
        identical(_api, service);
    try {
      final rawStatus = await service.lanHost().timeout(
        const Duration(seconds: 5),
      );
      final status = await _prepareBluetoothHost(rawStatus);
      if (!current()) return;
      if (status['enabled'] == true && !hosting) await _hostAwake(true);
      if (status['enabled'] != true && hosting) await _hostAwake(false);
      if (!current()) return;
      final changed =
          serverStatusStale || jsonEncode(status) != jsonEncode(lanHost);
      lanHost = status;
      serverStatusStale = false;
      if (changed) update();
      if (status['enabled'] == true) {
        final result = await service
            .history(limit: 20)
            .timeout(const Duration(seconds: 5));
        if (!current() || !hosting) return;
        final latest = _maps(result['turns']);
        final total = result['total'] as int? ?? latest.length;
        if (jsonEncode(latest) != jsonEncode(messages) ||
            total != historyTotal) {
          // Preserve pages already loaded in Old Conversations, while merging
          // committed phone turns from this same service and database.
          final merged = <int, Map<String, dynamic>>{};
          final knownIds = history
              .map((turn) => turn['id'])
              .whereType<int>()
              .toSet();
          final newestKnown = knownIds.isEmpty
              ? null
              : knownIds.reduce((a, b) => a > b ? a : b);
          final incoming = List<Map<String, dynamic>>.of(latest);
          var page = result;
          var pageTurns = latest;
          // A resumed desktop may have missed more than the 20-row display
          // window. Bridge that interval before updating the cached old pages.
          while (newestKnown != null &&
              page['hasMore'] == true &&
              pageTurns.isNotEmpty &&
              !pageTurns.any((turn) => knownIds.contains(turn['id'])) &&
              (pageTurns.first['id'] as int? ?? 0) > newestKnown) {
            final before = page['nextBeforeId'] as int?;
            if (before == null) throw StateError('缺少对话分页位置');
            page = await service
                .history(limit: 200, beforeId: before)
                .timeout(const Duration(seconds: 5));
            if (!current() || !hosting) return;
            pageTurns = _maps(page['turns']);
            if (pageTurns.isNotEmpty &&
                (pageTurns.last['id'] as int) >= before) {
              throw StateError('对话分页没有前进');
            }
            incoming.addAll(pageTurns);
          }
          for (final turn in [...history, ...incoming]) {
            if (turn['id'] case final int id) merged[id] = turn;
          }
          final ids = merged.keys.toList()..sort();
          if (history.isEmpty) {
            historyCursor = result['nextBeforeId'] as int?;
            historyMore = result['hasMore'] == true;
          }
          messages = latest;
          history = ids.map((id) => merged[id]!).toList();
          historyTotal = total;
          update();
        }
      }
    } catch (_) {
      // Keep the last transcript on an outage, but do not present an old
      // connected state as a fresh observation.
      if (current() && hosting && !serverStatusStale) {
        serverStatusStale = true;
        update();
      }
    }
  }

  Future<void> _hostAwake(bool enabled) async {
    if (!Platform.isWindows) return;
    final result = await const MethodChannel('sumoer/lifecycle')
        .invokeMethod<bool>('hostAwake', enabled);
    if (result != true) throw StateError('无法保持电脑运行，请检查系统电源状态');
  }

  Future<bool> setServerMode(bool enabled) async {
    if (!localDesktop || modeChanging) return false;
    if (calling || sending) {
      error = '请先结束当前通话或消息，再切换模式';
      update();
      return false;
    }
    modeChanging = true;
    ++_lanRefreshEpoch;
    error = null;
    update();
    try {
      final status = await api.setLanHost(enabled);
      if ((status['enabled'] == true) != enabled) throw StateError('模式切换未成功');
      try {
        await _hostAwake(enabled);
      } catch (_) {
        if (enabled) await api.setLanHost(false);
        rethrow;
      }
      lanHost = await _prepareBluetoothHost(status);
      serverStatusStale = false;
      if (!enabled) await refreshAll();
      return true;
    } catch (e) {
      error = e is SumoerApiException && e.statusCode == 409
          ? '请先在手机上挂断通话，再切换模式'
          : '模式切换失败，请确认本机服务已升级，且局域网接口可用';
      return false;
    } finally {
      modeChanging = false;
      update();
    }
  }

  Future<void> rotateLanCredential() async {
    if (!hosting || modeChanging) return;
    modeChanging = true;
    ++_lanRefreshEpoch;
    error = null;
    update();
    try {
      lanHost = await api.rotateLanHost();
      serverStatusStale = false;
    } catch (e) {
      error = e is SumoerApiException && e.statusCode == 409
          ? '请先在手机上挂断通话，再更新凭证'
          : '凭证更新失败，原连接状态未确认，请刷新后重试';
    } finally {
      modeChanging = false;
      update();
    }
  }

  Future<void> refreshAll() async {
    final service = api;
    final identity = health?['dataIdentity'];
    final personaRefresh = refreshPersona();
    loading = true;
    update();
    try {
      final result = await Future.wait([
        service.history(limit: 200),
        service.memories(),
        service.dreams(),
      ]);
      if (_disposed ||
          !identical(_api, service) ||
          health?['dataIdentity'] != identity) {
        return;
      }
      history = _maps(result[0]['turns']);
      historyTotal = result[0]['total'] as int? ?? history.length;
      historyCursor = result[0]['nextBeforeId'] as int?;
      historyMore = result[0]['hasMore'] == true;
      if (!calling && !sending) {
        messages = history.length > 20
            ? history.sublist(history.length - 20)
            : List.of(history);
      }
      memories = _maps(result[1]['memories']);
      dreams = _maps(result[2]['dreams']);
      if (_sharedMemoryWorkspace && _memoryBaseView != null) {
        _memoryBaseView = {
          ..._memoryBaseView!,
          'memories': memories,
          'history': {'turns': history, 'total': historyTotal},
        };
        await _refreshMemoryJournalState();
      }
    } catch (e) {
      if (!_disposed &&
          identical(_api, service) &&
          health?['dataIdentity'] == identity) {
        error = '$e';
      }
    } finally {
      await personaRefresh;
      if (!_disposed &&
          identical(_api, service) &&
          health?['dataIdentity'] == identity) {
        loading = false;
        update();
      }
    }
  }

  Future<void>? _dreamRefreshing;
  SumoerApi? _dreamService;
  Object? _dreamIdentity;
  bool dreamsLoading = false;
  String? dreamsError;

  Future<void> refreshDreams() {
    if (_disposed) return Future.value();
    final service = _api;
    final identity = health?['dataIdentity'];
    if (_dreamRefreshing != null &&
        identical(service, _dreamService) &&
        identity == _dreamIdentity) {
      return _dreamRefreshing!;
    }
    _dreamService = service;
    _dreamIdentity = identity;
    dreamsLoading = true;
    dreamsError = null;
    final completion = Completer<void>();
    final request = completion.future;
    _dreamRefreshing = request;
    update();
    bool current() =>
        !_disposed &&
        identical(_api, service) &&
        health?['dataIdentity'] == identity &&
        identical(_dreamRefreshing, request);
    unawaited(() async {
      try {
        if (service == null) throw StateError('请先连接服务');
        final next = _maps((await service.dreams())['dreams']);
        if (current()) dreams = next;
      } catch (e) {
        if (current()) dreamsError = '梦境记录暂时无法刷新，请重试';
      } finally {
        if (identical(_dreamRefreshing, request)) {
          _dreamRefreshing = null;
          if (!_disposed) {
            dreamsLoading = false;
            update();
          }
        }
        completion.complete();
      }
    }());
    return request;
  }

  Future<void> loadOlder() async {
    if (!historyMore || loading) return;
    final service = api;
    loading = true;
    update();
    try {
      final result = await service.history(beforeId: historyCursor);
      if (_disposed || !identical(service, _api)) return;
      history = [..._maps(result['turns']), ...history];
      historyMore = result['hasMore'] == true;
      historyCursor = result['nextBeforeId'] as int?;
    } catch (e) {
      error = '$e';
    } finally {
      loading = false;
      update();
    }
  }

  Future<void> send(String text) async {
    if (_chatResumeFlight != null) await _chatResumeFlight;
    if (!connected ||
        sending ||
        connecting ||
        text.trim().isEmpty ||
        calling ||
        hosting ||
        modeChanging) {
      return;
    }
    final service = api;
    final reliable = _recoverableChat;
    final requestId = const Uuid().v4();
    final selectedSession = sessionId ?? (reliable ? const Uuid().v4() : null);
    final entry = <String, dynamic>{
      'requestId': requestId,
      'sessionId': selectedSession,
      'userId': const Uuid().v4(),
      'answerId': const Uuid().v4(),
      'answer': '',
      'payload': {
        'sessionId': ?selectedSession,
        'requestId': requestId,
        'text': text.trim(),
        'provider': 'deepseek',
        'sleepMode': sleepMode,
        'contextRounds': contextRounds,
        if (reliable) 'recoverable': true,
      },
    };
    final scope = reliable ? _scopeFor(service) : null;
    if (scope != null) {
      sending = true;
      update();
      try {
        await _chatJournal.put(scope, entry);
      } catch (_) {
        sending = false;
        error = '这句话未能安全保存在本机，本次未发送，请保留输入内容';
        update();
        return;
      }
      if (_disposed || !identical(service, _api)) {
        sending = false;
        return;
      }
      _blockedChatScope = null;
    }
    await _deliverChat(service, entry, scope);
  }

  Future<void> resumePendingChat() {
    if (_disposed || !connected || !_recoverableChat) return Future.value();
    if (_chatResumeFlight != null) return _chatResumeFlight!;
    final flight = _resumePendingChat();
    _chatResumeFlight = flight;
    return flight.whenComplete(() {
      if (identical(_chatResumeFlight, flight)) _chatResumeFlight = null;
    });
  }

  Future<void> _resumePendingChat() async {
    final service = _api;
    if (_disposed ||
        service == null ||
        !connected ||
        !_recoverableChat ||
        calling ||
        sending) {
      return;
    }
    final scope = _scopeFor(service);
    if (_blockedChatScope == scope) return;
    try {
      final pending = await _chatJournal.pending(scope);
      for (final entry in pending) {
        if (_disposed ||
            !identical(service, _api) ||
            _scopeFor(service) != scope ||
            calling ||
            sending) {
          return;
        }
        if (entry['cancelled'] == true) {
          await service.cancelChat(
            '${entry['requestId']}',
            '${entry['sessionId']}',
          );
          await _chatJournal.remove(scope, '${entry['requestId']}');
        } else {
          await _deliverChat(service, entry, scope);
        }
      }
    } catch (e) {
      if (!_disposed && identical(service, _api)) {
        if (e is SumoerApiException &&
            const [400, 401, 403, 409].contains(e.statusCode)) {
          _blockedChatScope = scope;
        }
        error =
            '待发送对话已保留，当前尚未恢复：${e is SumoerApiException ? e.message : '连接或本机保存未成功'}';
        update();
      }
    }
  }

  Future<void> _deliverChat(
    SumoerApi service,
    Map<String, dynamic> entry,
    String? scope,
  ) async {
    error = null;
    sending = true;
    final payload = Map<String, dynamic>.from(entry['payload'] as Map);
    final user = <String, dynamic>{
      'id': entry['userId'],
      'role': 'user',
      'content': payload['text'],
      'operationId': entry['requestId'],
      'sessionId': entry['sessionId'],
    };
    final answer = <String, dynamic>{
      'id': entry['answerId'],
      'role': 'assistant',
      'content': entry['answer'] ?? '',
      'incomplete': true,
      'operationId': entry['requestId'],
      'sessionId': entry['sessionId'],
    };
    for (final item in [user, answer]) {
      final index = messages.indexWhere(
        (m) =>
            m['id'] == item['id'] ||
            m['operationId'] == entry['requestId'] && m['role'] == item['role'],
      );
      if (index < 0) {
        messages = [...messages, item];
      } else {
        messages[index] = item;
      }
    }
    if (entry['sessionId'] is String) sessionId = entry['sessionId'] as String;
    _activeChatEntry = entry;
    _activeChatScope = scope;
    _activeChatService = service;
    update();
    final done = Completer<void>();
    final epoch = ++_chatEpoch;
    bool current() =>
        !_disposed && epoch == _chatEpoch && identical(service, _api);
    _chatDone = done;
    var completed = false;
    var checkpointCharacters = 0;
    final checkpointClock = Stopwatch()..start();
    try {
      final stream = scope == null
          ? service.chatStream(payload)
          : service.recoverChatStream({
              ...payload,
              if (entry['eventId'] is num) 'afterEventId': entry['eventId'],
            }, recoveryWindow: Duration(seconds: recoveryWindowSeconds));
      _chat = stream.listen(
        (event) {
          if (!current()) return;
          switch (event['type']) {
            case 'session':
              sessionId = event['sessionId'] as String? ?? sessionId;
            case 'status':
              stage = stageLabel('${event['stage']}');
            case 'delta':
              answer['content'] =
                  event['text'] ??
                  '${answer['content']}${event['delta'] ?? ''}';
            case 'done':
              answer['content'] = event['text'] ?? answer['content'];
              answer['sources'] = event['sources'];
              answer['segments'] = event['segments'];
              answer['incomplete'] = false;
              completed = true;
            case 'error':
              error = '${event['message'] ?? '回复失败'}';
              if (scope != null) _blockedChatScope = scope;
          }
          final currentCharacters = '${answer['content']}'.length;
          if (scope != null &&
              (const ['session', 'done', 'error'].contains(event['type']) ||
                  currentCharacters - checkpointCharacters >= 256 ||
                  checkpointClock.elapsedMilliseconds >= 500)) {
            checkpointCharacters = currentCharacters;
            checkpointClock.reset();
            entry['answer'] = answer['content'];
            if (event['eventId'] is num) entry['eventId'] = event['eventId'];
            final snapshot = Map<String, dynamic>.from(
              jsonDecode(jsonEncode(entry)) as Map,
            );
            _chatCheckpoint = _chatCheckpoint.then(
              (_) => _chatJournal.put(scope, snapshot),
            );
            // Observe storage failure immediately; the awaited chain below still
            // rejects and preserves the old durable checkpoint for the next run.
            unawaited(
              _chatCheckpoint.then<void>(
                (_) {},
                onError: (Object e, StackTrace stack) {
                  if (current()) {
                    error = '回复已接收，但本机保存失败，已有记录保留';
                    update();
                  }
                },
              ),
            );
          }
          update();
        },
        onError: (Object e) {
          if (current()) {
            if (e is SumoerApiException &&
                const [400, 401, 403, 409].contains(e.statusCode) &&
                scope != null) {
              _blockedChatScope = scope;
            }
            error = scope != null
                ? '这轮对话已保留，正在等待连接恢复'
                : e is SumoerApiException
                ? e.message
                : e is TimeoutException
                ? '回复等待超时，未完成内容已保留，请检查网络'
                : '回复连接中断，未完成内容已保留';
          }
          if (!done.isCompleted) done.complete();
        },
        onDone: () {
          if (!done.isCompleted) done.complete();
        },
      );
      await done.future;
      await _chatCheckpoint;
      if (current() && completed && scope != null) {
        await _chatJournal.remove(scope, '${entry['requestId']}');
      }
      if (current() && answer['incomplete'] == true && error == null) {
        error = '回复未完成，内容已保留';
      }
    } catch (_) {
      if (current()) error = '这轮对话尚未完成，已有内容已保留';
    } finally {
      if (current()) {
        _chat = null;
        _chatCheckpoint = Future.value();
        _activeChatEntry = null;
        _activeChatScope = null;
        _activeChatService = null;
        if (identical(_chatDone, done)) _chatDone = null;
        sending = false;
        stage = '';
        update();
      }
    }
  }

  Future<void> _flushChatCancellation(
    SumoerApi service,
    String scope,
    Map<String, dynamic> entry,
  ) async {
    try {
      await service.cancelChat(
        '${entry['requestId']}',
        '${entry['sessionId']}',
      );
      await _chatJournal.remove(scope, '${entry['requestId']}');
    } catch (_) {
      /* Retain the durable tombstone for automatic reconnection. */
    }
  }

  Future<void> cancelMessage() async {
    ++_chatEpoch;
    final subscription = _chat, done = _chatDone;
    final entry = _activeChatEntry,
        scope = _activeChatScope,
        service = _activeChatService;
    _chatDone = null;
    if (done?.isCompleted == false) done!.complete();
    unawaited(subscription?.cancel() ?? Future.value());
    var cancellationStored = true;
    if (entry != null && scope != null && service != null) {
      try {
        try {
          await _chatCheckpoint;
        } catch (_) {
          /* Preserve the earlier checkpoint. */
        }
        await _chatJournal.cancel(scope, '${entry['requestId']}');
        unawaited(_flushChatCancellation(service, scope, entry));
      } catch (_) {
        cancellationStored = false;
        _blockedChatScope = scope;
      }
    }
    _chatCheckpoint = Future.value();
    _activeChatEntry = null;
    _activeChatScope = null;
    _activeChatService = null;
    _chat = null;
    sending = false;
    stage = '';
    error = cancellationStored
        ? '已停止本次回复，未完成内容保留'
        : '本次回复已停止，但取消状态未能保存，已暂停自动恢复以保留原记录';
    update();
  }

  Future<bool> saveMemory(
    String id,
    String title,
    String content,
    String kind, {
    int? baseVersion,
    Map<String, dynamic>? baseCard,
    String? expectedStoreId,
  }) async {
    try {
      if (offlineMemoryMode || !connected) {
        throw StateError('保全副本只读，请连接服务器后修改记忆');
      }
      if (expectedStoreId != null && expectedStoreId != memorySyncStoreId) {
        throw StateError('连接已更换，请保留草稿并重新打开编辑');
      }
      if (_sharedMemoryWorkspace) {
        final current =
            baseCard ?? memories.firstWhere((card) => card['id'] == id);
        await _memoryJournal!.queueMemory(
          id: id,
          baseVersion:
              baseVersion ??
              (current['record']?['version'] as num?)?.toInt() ??
              0,
          kind: 'update',
          card: {'title': title, 'content': content, 'kind': kind},
          baseCard: current,
        );
        await _refreshMemoryJournalState();
        unawaited(_synchronizeMemoryWorkspace());
        error = null;
        return true;
      }
      await api.updateMemory(id, {
        'title': title,
        'content': content,
        'kind': kind,
      });
      memories = _maps((await api.memories())['memories']);
      error = null;
      update();
      return true;
    } catch (e) {
      error = '$e';
      update();
      return false;
    }
  }

  Future<bool> deleteMemory(
    String id, {
    int? baseVersion,
    Map<String, dynamic>? baseCard,
    String? expectedStoreId,
  }) async {
    try {
      if (offlineMemoryMode || !connected) {
        throw StateError('保全副本只读，请连接服务器后删除记忆');
      }
      if (expectedStoreId != null && expectedStoreId != memorySyncStoreId) {
        throw StateError('连接已更换，请重新核对删除对象');
      }
      if (_sharedMemoryWorkspace) {
        final current =
            baseCard ?? memories.firstWhere((card) => card['id'] == id);
        await _memoryJournal!.queueMemory(
          id: id,
          baseVersion:
              baseVersion ??
              (current['record']?['version'] as num?)?.toInt() ??
              0,
          kind: 'delete',
          baseCard: current,
        );
        await _refreshMemoryJournalState();
        unawaited(_synchronizeMemoryWorkspace());
        error = null;
        return true;
      }
      await api.deleteMemory(id);
      memories = _maps((await api.memories())['memories']);
      error = null;
      update();
      return true;
    } catch (e) {
      error = '$e';
      update();
      return false;
    }
  }

  Future<bool> savePersona(
    String content, {
    String? baseContent,
    String? expectedStoreId,
    String? expectedSource,
  }) async {
    try {
      if (offlineMemoryMode || !connected) {
        throw StateError('保全副本只读，请连接服务器后修改人设');
      }
      if (expectedSource != null && expectedSource != personaEditSource) {
        throw StateError('连接已更换，请保留人设草稿再重新打开编辑');
      }
      if (expectedStoreId != null && expectedStoreId != memorySyncStoreId) {
        throw StateError('连接已更换，请保留人设草稿再重新打开编辑');
      }
      if (_sharedMemoryWorkspace) {
        await _memoryJournal!.queuePersona(
          baseHash: sha256
              .convert(
                utf8.encode(
                  baseContent ?? '${_memoryBaseView?['persona'] ?? persona}',
                ),
              )
              .toString(),
          content: content,
        );
        await _refreshMemoryJournalState();
        unawaited(_synchronizeMemoryWorkspace());
        error = null;
        return true;
      }
      final service = api, source = personaEditSource;
      final identity =
          health?['dataIdentity'] ?? health?['instance']?['dataIdentity'];
      final store = health?['instance']?['storeId'] ?? identity;
      if (identity == null || store == null) {
        throw StateError('无法核对服务身份，请保留人设草稿并重新连接');
      }
      final operationId = const Uuid().v4();
      final result = await service.request(
        '/api/memory-sync/operations',
        method: 'POST',
        body: {
          'schemaVersion': 1,
          'storeId': store,
          'dataIdentity': identity,
          'operation': {
            'operationId': operationId,
            'target': 'persona',
            'kind': 'update',
            'baseHash': sha256
                .convert(utf8.encode(baseContent ?? persona))
                .toString(),
            'content': content,
            'createdAt': DateTime.now().toUtc().toIso8601String(),
          },
        },
      );
      if (source != personaEditSource || !identical(service, _api)) {
        throw StateError('连接已更换，请保留人设草稿并核对原服务保存结果');
      }
      if (result['status'] != 'applied' ||
          result['operationId'] != operationId) {
        throw StateError('人设已在其他端修改或保存未确认；草稿仍在编辑框，请复制保留后刷新核对');
      }
      _invalidatePersonaReads();
      _onlinePersona = '${result['record']?['content'] ?? content.trim()}';
      _personaApi = service;
      _personaSource = source;
      persona = _onlinePersona!;
      error = null;
      update();
      return true;
    } catch (e) {
      error = '$e';
      update();
      return false;
    }
  }

  Future<bool> importMemories(String text) async {
    try {
      if (offlineMemoryMode || !connected) {
        throw StateError('保全副本只读，请连接服务器后导入记忆');
      }
      await api.importMemories(text);
      memories = _maps((await api.memories())['memories']);
      error = null;
      update();
      return true;
    } catch (e) {
      error = '$e';
      update();
      return false;
    }
  }

  Map<String, dynamic> get settings => {
    'recoveryWindowSeconds': RecoveryPreferences.window(recoveryWindowSeconds),
    'recoveryCacheMiB': RecoveryPreferences.cache(recoveryCacheMiB),
    'sleepMode': sleepMode,
    'autoEnd': autoEnd,
    'interruptionSensitivity': VoicePreferences.sensitivity(
      interruptionSensitivity,
    ),
    'autoEndMinutes': VoicePreferences.minutes(autoEndMinutes),
    'contextRounds': contextRounds,
    'voiceCueSettings': Map.of(cues),
    'speechVolume': VoicePreferences.volume(speechVolume),
  };
  Future<void> setSpeechVolume(double value) async {
    final gain = VoicePreferences.volume(value);
    final request = ++_speechVolumeRequest;
    speechVolume = gain;
    _pendingSpeechVolume = gain;
    update();
    // Coalesce stale slider writes and send only the changed preference.
    final operation = _speechVolumeWrite.then((_) async {
      if (_disposed || request != _speechVolumeRequest) return;
      await _prefs?.setDouble('speechVolume', gain);
      if (_disposed || request != _speechVolumeRequest) return;
      try {
        await _voice?.settings({'speechVolume': gain});
      } catch (e) {
        if (request == _speechVolumeRequest) {
          error = '$e';
          update();
        }
      }
    });
    _speechVolumeWrite = operation.catchError((Object e) {
      if (!_disposed) {
        error = '$e';
        update();
      }
    });
    await _speechVolumeWrite;
  }

  Future<void> saveSettings() async {
    speechVolume = VoicePreferences.volume(speechVolume);
    await _prefs?.setDouble('speechVolume', speechVolume);
    interruptionSensitivity = VoicePreferences.sensitivity(
      interruptionSensitivity,
    );
    autoEndMinutes = VoicePreferences.minutes(autoEndMinutes);
    await _prefs?.setString('interruptionSensitivity', interruptionSensitivity);
    await _prefs?.setInt('autoEndMinutes', autoEndMinutes);
    await _prefs?.setBool('sleepMode', sleepMode);
    await _prefs?.setBool('autoEnd', autoEnd);
    await _prefs?.setInt('contextRounds', contextRounds);
    await _prefs?.setString('voiceCues', jsonEncode(cues));
    try {
      await _voice?.settings(settings);
    } catch (e) {
      error = '$e';
    }
    update();
  }

  Future<void> saveRecoverySettings({
    required int seconds,
    required int cacheMiB,
  }) async {
    recoveryWindowSeconds = RecoveryPreferences.window(seconds);
    recoveryCacheMiB = RecoveryPreferences.cache(cacheMiB);
    _prefs ??= await SharedPreferences.getInstance();
    if (!await _prefs!.setInt('recoveryWindowSeconds', recoveryWindowSeconds) ||
        !await _prefs!.setInt('recoveryCacheMiB', recoveryCacheMiB)) {
      throw StateError('连接恢复设置未能保存，尚未应用到通话');
    }
    await _voice?.settings({
      'recoveryWindowSeconds': recoveryWindowSeconds,
      'recoveryCacheMiB': recoveryCacheMiB,
    });
    update();
  }

  Future<void> resetRecoverySettings() =>
      saveRecoverySettings(seconds: 120, cacheMiB: 32);

  Future<void> _restoreInterruptedVoice() async {
    final saved = _pendingRecoveryVoice;
    final service = _api;
    if (saved == null || service == null || !connected || calling || sending) {
      return;
    }
    if (saved['origin'] != service.origin.toString() ||
        saved['dataIdentity'] != health?['dataIdentity'] ||
        saved['recoveryScope'] != service.recoveryScope ||
        saved['sessionId'] is! String) {
      return;
    }
    _pendingRecoveryVoice = null;
    await startCall(recoverySessionId: saved['sessionId'] as String);
  }

  Future<void> startCall({String? recoverySessionId}) async {
    if (!connected ||
        calling ||
        sending ||
        connecting ||
        hosting ||
        modeChanging) {
      return;
    }
    if (_voice == null) {
      error = '当前平台没有可用的原生通话引擎';
      update();
      return;
    }
    callState = 'connecting';
    final attempt = ++_callAttempt;
    _callClock = Stopwatch()..start();
    error = null;
    sessionId = recoverySessionId ?? const Uuid().v4();
    update();
    try {
      final cookie = await api.pair();
      if (_disposed || attempt != _callAttempt || callState != 'connecting') {
        return;
      }
      debugPrint(
        'SUMOER_CALL_TIMING ${jsonEncode({'phase': 'pair', 'elapsedMs': _callClock?.elapsedMilliseconds})}',
      );
      final voiceUrl = api.origin
          .replace(
            scheme: api.origin.scheme == 'https' ? 'wss' : 'ws',
            path: '/api/voice',
          )
          .toString();
      await _voice.start({
        'origin': api.origin.toString(),
        'dataIdentity': health?['dataIdentity'],
        'recoveryScope': api.recoveryScope,
        'cookie': cookie,
        'url': voiceUrl,
        'sessionId': sessionId,
        'provider': 'deepseek',
        if (_certificateSha256 != null) 'certificateSha256': _certificateSha256,
        if (_remoteConfig != null) 'easytier': _remoteConfig,
        ...settings,
      });
    } catch (e) {
      if (_disposed || attempt != _callAttempt) return;
      callState = 'closed';
      error = '$e';
      update();
    }
  }

  Future<void> stopCall({String reason = 'manual'}) async {
    if (!calling) return;
    ++_callAttempt;
    callState = 'closing';
    update();
    try {
      await _voice?.stop(reason: reason);
      final status = await _voice?.attach().timeout(const Duration(seconds: 5));
      if (!_disposed && status != null && callState == 'closing') {
        _onVoice({'event': 'state', ...status});
      }
    } catch (e) {
      error = '$e';
      update();
    }
  }

  Future<void> previewCue(String kind) async {
    if (calling || hosting || modeChanging) return;
    final search = kind.startsWith('search');
    final enabled =
        cues['enabled'] == true && (!search || cues['searchEnabled'] == true);
    if (!enabled) {
      error = '请先打开提示音';
      update();
      return;
    }
    final profile = search
        ? (kind == 'search-deep' ? 1.7 : 1.35)
        : (kind == 'end' ? (sleepMode ? 2.3 : 2.7) : (sleepMode ? 0.65 : 1.0));
    final gain =
        (cues[search ? 'searchVolume' : 'volume'] as num).toDouble() *
        profile *
        (sleepMode && search ? 0.631 : 1);
    try {
      await _voice?.preview(kind, gain);
      error = null;
    } catch (e) {
      error = '$e';
    }
    update();
  }

  void _onVoice(Map<String, dynamic> event) {
    switch (event['event']) {
      case 'state':
        callState = '${event['state'] ?? 'closed'}';
        if (event['captureSuspended'] is bool) {
          captureSuspended = event['captureSuspended'] as bool;
        }
        if (captureSuspended) stage = '录音已暂停，已保存的对话正在自动恢复';
        if (callState == 'connected') {
          debugPrint(
            'SUMOER_CALL_TIMING ${jsonEncode({'phase': 'connected', 'elapsedMs': _callClock?.elapsedMilliseconds})}',
          );
        }
        sessionId = event['sessionId'] as String? ?? sessionId;
        startedAt = (event['startedAt'] as num?)?.toInt() ?? startedAt;
        final config = event['config'];
        if (config is Map && callState != 'closed') {
          _activeVoiceConfig = Map<String, dynamic>.from(config);
          if (config.containsKey('speechVolume')) {
            final echoed = VoicePreferences.volume(config['speechVolume']);
            if (_pendingSpeechVolume == null ||
                (echoed - _pendingSpeechVolume!).abs() < .000001) {
              speechVolume = echoed;
              _pendingSpeechVolume = null;
            }
          }
          sleepMode = config['sleepMode'] as bool? ?? sleepMode;
          autoEnd = config['autoEnd'] as bool? ?? autoEnd;
          interruptionSensitivity = VoicePreferences.sensitivity(
            config['interruptionSensitivity'],
          );
          autoEndMinutes = VoicePreferences.minutes(config['autoEndMinutes']);
          contextRounds =
              (config['contextRounds'] as num?)?.toInt() ?? contextRounds;
          if (config.containsKey('recoveryWindowSeconds')) {
            recoveryWindowSeconds = RecoveryPreferences.window(
              config['recoveryWindowSeconds'],
            );
          }
          if (config.containsKey('recoveryCacheMiB')) {
            recoveryCacheMiB = RecoveryPreferences.cache(
              config['recoveryCacheMiB'],
            );
          }
          if (config['voiceCueSettings'] is Map) {
            cues.addAll(Map<String, dynamic>.from(config['voiceCueSettings']));
          }
        }
        if (callState == 'closed') {
          captureSuspended = false;
          _pendingSpeechVolume = null;
          level = 0;
          audioLevel.value = 0;
          stage = '';
          if (event['reason'] == 'silence') {
            _disconnectForSleep(nativeOwnsStop: Platform.isAndroid);
          } else if (!connectionSleeping) {
            unawaited(refreshDreams());
          }
        }
      case 'diagnostics':
        // A narrow timing receipt excludes audio, text, URLs and credentials.
        if (event['phase'] is String) {
          debugPrint(
            'SUMOER_CALL_TIMING ${jsonEncode({'phase': event['phase'], if (event['elapsedMs'] is num) 'elapsedMs': event['elapsedMs'], if (event['queuedFrames'] is num) 'queuedFrames': event['queuedFrames']})}',
          );
        }
        return;
      case 'level':
        level = (event['level'] as num?)?.toDouble() ?? 0;
        audioLevel.value = level;
        return;
      case 'error':
        error = '${event['message']}';
      case 'session_end_sync':
        if (event['message'] != null && event['message'] != '') {
          error = '${event['message']}';
        }
      case 'message':
        final m = Map<String, dynamic>.from(event['message'] as Map);
        if (m['type'] == 'error') error = '${m['message']}';
        if (m['type'] == 'status') {
          stage = captureSuspended
              ? '录音已暂停，已保存的对话正在自动恢复'
              : stageLabel('${m['stage'] ?? m['state']}');
        }
        if (m['type'] == 'transcript' && m['text'] != null) {
          final id =
              '${m['responseId'] ?? m['utteranceId'] ?? sessionId}:${m['role']}';
          var index = messages.indexWhere((item) => item['id'] == id);
          // Only a service backlog replay may match a persisted history row.
          // Fresh, repeated phrases are separate turns and must stay separate.
          if (index < 0 && event['replay'] == true) {
            index = messages.lastIndexWhere(
              (item) =>
                  item['sessionId'] == sessionId &&
                  item['role'] == m['role'] &&
                  item['content'] == m['text'],
            );
          }
          final item = <String, dynamic>{
            'id': id,
            'sessionId': sessionId,
            'role': m['role'],
            'content': m['text'],
            'sources': m['sources'],
            'segments': m['segments'],
          };
          if (index < 0) {
            messages = [...messages, item];
          } else {
            messages[index] = item;
          }
        }
    }
    update();
  }

  Map<String, dynamic> _activeVoiceConfig = {};

  static List<Map<String, dynamic>> _maps(dynamic value) =>
      (value as List? ?? [])
          .map((v) => Map<String, dynamic>.from(v as Map))
          .toList();
  static String stageLabel(String value) =>
      const {
        'memory': '正在回想',
        'deciding_search': '正在判断是否需要搜索',
        'search_plan': '正在规划搜索',
        'search_quick': '正在快速搜索',
        'search_read': '正在阅读来源',
        'search_deep': '正在深度阅读',
        'search_complete': '搜索结束',
        'generate': '正在想',
        'tts': '准备开口',
        'playback': '助手正在说',
        'thinking': '助手正在想',
        'speaking': '助手正在说',
        'listening': '助手正在听',
      }[value] ??
      '';
  Future<void> shutdown() async {
    ++_callAttempt;
    try {
      await _voice?.stop();
    } finally {
      try {
        if (localDesktop && hosting) await api.setLanHost(false);
      } finally {
        try {
          if (Platform.isWindows) await _hostAwake(false);
        } finally {
          await _local.close();
          for (final backend in _previousLocalBackends) {
            await backend.close();
          }
        }
      }
    }
  }

  @override
  void dispose() {
    ++_pairingEpoch;
    _cancelPairingRetry();
    ++_callAttempt;
    ++_connectionEpoch;
    ++_chatEpoch;
    _disposed = true;
    audioLevel.dispose();
    _refresh?.cancel();
    _memoryBackup?.dispose();
    _memoryWorkspaceTimer?.cancel();
    unawaited(_voiceEvents?.cancel());
    unawaited(_connectionEvents?.cancel());
    unawaited(_chat?.cancel());
    unawaited(_voice?.dispose());
    _api?.close();
    if (Platform.isAndroid) unawaited(_remote.release().catchError((_) {}));
    if (Platform.isAndroid) unawaited(_automatic.release().catchError((_) {}));
    if (Platform.isWindows && _bluetoothHost.state != null) {
      unawaited(_bluetoothHost.stop().catchError((_) {}));
    }
    _automatic.dispose();
    super.dispose();
  }
}

class _OfflineBackupTransport implements MemoryBackupTransport {
  @override
  void cancel() {}
  @override
  Stream<List<int>> downloadSnapshot() => Stream.error(StateError('offline'));
  @override
  Future<Map<String, dynamic>> fetchRevision() =>
      Future.error(StateError('offline'));
}
