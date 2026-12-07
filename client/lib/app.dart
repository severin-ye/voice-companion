import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show ScrollDirection;
import 'package:flutter/services.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import 'app_controller.dart';
import 'data/agent_control.dart';
import 'memory_view.dart';
import 'product_version.dart';
import 'widgets/companion_icons.dart';
import 'widgets/growth_activity_page.dart';
import 'widgets/memory_backup_card.dart';
import 'widgets/owner_prompt_page.dart';
import 'widgets/prompt_management_page.dart';
import 'widgets/speech_settings_card.dart';
import 'widgets/recovery_settings_card.dart';

const ink = Color(0xff101b18),
    paper = Color(0xffe1deca),
    jade = Color(0xff8aa99b),
    rose = Color(0xffad6b79);

class SumoerApp extends StatelessWidget {
  const SumoerApp({super.key, required this.model, this.agentRenderer});
  final AppController model;
  final AgentRenderer? agentRenderer;
  @override
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    title: '语音陪伴助手',
    theme: ThemeData(
      brightness: Brightness.dark,
      useMaterial3: true,
      scaffoldBackgroundColor: ink,
      colorScheme: ColorScheme.fromSeed(
        seedColor: jade,
        brightness: Brightness.dark,
        surface: const Color(0xff18231f),
        primary: jade,
        onSurface: paper,
      ),
      fontFamily: 'Microsoft YaHei',
      textTheme: ThemeData.dark().textTheme.apply(
        fontFamily: 'Microsoft YaHei',
        bodyColor: paper,
        displayColor: paper,
      ),
      inputDecorationTheme: InputDecorationTheme(
        border: OutlineInputBorder(borderRadius: BorderRadius.circular(16)),
        filled: true,
        fillColor: const Color(0xff14201b),
      ),
      cardTheme: CardThemeData(
        color: const Color(0xff1c2923),
        elevation: 0,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(22)),
      ),
      dividerColor: const Color(0xff34463d),
    ),
    home: AppShell(model: model, agentRenderer: agentRenderer),
  );
}

class AppShell extends StatefulWidget {
  const AppShell({super.key, required this.model, this.agentRenderer});
  final AppController model;
  final AgentRenderer? agentRenderer;
  @override
  State<AppShell> createState() => _AppShellState();
}

class _AppShellState extends State<AppShell> with WidgetsBindingObserver {
  int page = 0;
  final text = TextEditingController(), search = TextEditingController();
  final idleMinutes = TextEditingController();
  final idleMinutesFocus = FocusNode();
  String? idleMinutesError;
  final transcriptScroll = ScrollController();
  final historyScroll = ScrollController();
  List<Map<String, dynamic>> _historyWindow = [];
  List<Map<String, dynamic>>? _historySource;
  bool _historySyncQueued = false;
  Timer? ticker;
  Object? _transcriptSnapshot;
  bool _followTranscript = true;
  bool _transcriptUserScrolling = false;
  bool _transcriptFollowQueued = false;
  bool _bedsideConversation = false;
  AppController get m => widget.model;
  @override
  void initState() {
    super.initState();
    widget.agentRenderer?.bind(
      navigate: _agentNavigate,
      renderCurrent: _agentRenderCurrent,
      currentPage: () => const ['call', 'memory', 'history', 'settings'][page],
    );
    idleMinutes.text = '${m.autoEndMinutes}';
    idleMinutesFocus.addListener(() {
      if (!idleMinutesFocus.hasFocus) saveIdleMinutes();
    });
    WidgetsBinding.instance.addObserver(this);
    _transcriptSnapshot = transcriptSnapshot();
    syncHistoryWindow();
    m.addListener(changed);
    queueTranscriptFollow();
    ticker = Timer.periodic(const Duration(seconds: 1), (_) {
      if (m.calling && mounted) setState(() {});
    });
  }

  Future<void> _agentNavigate(String name) async {
    if (!mounted || !m.connected) {
      throw const AgentCommandException(
        'not_connected',
        'Application is not connected',
      );
    }
    final index = const ['call', 'memory', 'history', 'settings'].indexOf(name);
    if (index < 0) {
      throw const AgentCommandException('invalid_page', 'Unsupported page');
    }
    setState(() {
      page = index;
      search.clear();
    });
    await _agentRenderCurrent();
  }

  Future<void> _agentRenderCurrent() async {
    if (!mounted) {
      throw const AgentCommandException('renderer_unavailable', 'No AppShell');
    }
    final rendered = Completer<void>();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) {
        rendered.completeError(
          const AgentCommandException(
            'not_connected',
            'Application is not connected',
          ),
        );
      } else {
        widget.agentRenderer?.recordFrame();
        rendered.complete();
      }
    });
    // A hidden native window may pause ordinary vsync. Render the same real
    // widget tree on demand without showing the window or taking focus.
    WidgetsBinding.instance.scheduleWarmUpFrame();
    await rendered.future.timeout(const Duration(seconds: 5));
  }

  // Text streaming mutates the last map in place; voice updates either of
  // the newest user/assistant pair. Snapshot those values, not the whole history,
  // so frequent call-state notifications remain constant work.
  Object transcriptSnapshot() {
    Object? tail(int offset) {
      final index = m.messages.length - 1 - offset;
      if (index < 0) return null;
      final item = m.messages[index];
      return (
        item['id'],
        item['role'],
        item['content'],
        item['incomplete'],
        item['sources'],
      );
    }

    return (m.messages.length, tail(0), tail(1));
  }

  void changed() {
    if (!mounted) return;
    if (!idleMinutesFocus.hasFocus &&
        idleMinutesError == null &&
        idleMinutes.text != '${m.autoEndMinutes}') {
      idleMinutes.text = '${m.autoEndMinutes}';
    }
    final snapshot = transcriptSnapshot();
    final contentChanged = snapshot != _transcriptSnapshot;
    _transcriptSnapshot = snapshot;
    syncHistoryWindow();
    setState(() {});
    if (contentChanged && page == 0) queueTranscriptFollow();
  }

  // API/DB history stays ascending. This ephemeral reading window is descending.
  // Compare list identity before any scan: audio/status notifications do no work.
  void syncHistoryWindow({bool latest = false}) {
    if (!latest && identical(_historySource, m.history)) return;
    _historySource = m.history;
    final atTop = !historyScroll.hasClients || historyScroll.offset <= 1;
    if (latest || atTop || _historyWindow.isEmpty) {
      _historyWindow = m.history.reversed
          .map((turn) => Map<String, dynamic>.of(turn))
          .toList();
      return;
    }
    // Freeze existing rows (including variable-height content) while reading.
    // New messages wait; older pages only extend the tail, so both the selected
    // message and its exact position survive refreshes and background arrivals.
    final oldest = _historyWindow.last['id'];
    if (oldest is int) {
      _historyWindow.addAll(
        m.history.reversed
            .where((turn) => turn['id'] is int && (turn['id'] as int) < oldest)
            .map((turn) => Map<String, dynamic>.of(turn)),
      );
    }
  }

  void latestHistory() {
    if (historyScroll.hasClients) historyScroll.jumpTo(0);
    setState(() => syncHistoryWindow(latest: true));
  }

  bool historyScrolled(ScrollNotification notification) {
    if (notification.depth == 0 &&
        notification.metrics.pixels <= 1 &&
        !_historySyncQueued) {
      _historySyncQueued = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _historySyncQueued = false;
        if (mounted && historyScroll.hasClients && historyScroll.offset <= 1) {
          setState(() => syncHistoryWindow(latest: true));
        }
      });
    }
    return false;
  }

  void queueTranscriptFollow() {
    if (!_followTranscript || _transcriptFollowQueued) return;
    _transcriptFollowQueued = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _transcriptFollowQueued = false;
      // A gesture may start after the update queued this callback.
      if (!mounted ||
          page != 0 ||
          !_followTranscript ||
          _transcriptUserScrolling ||
          !transcriptScroll.hasClients) {
        return;
      }
      final position = transcriptScroll.position;
      if (position.extentAfter > 1) {
        transcriptScroll.animateTo(
          position.maxScrollExtent,
          duration: const Duration(milliseconds: 160),
          curve: Curves.easeOut,
        );
      }
    });
  }

  bool transcriptScrolled(ScrollNotification notification) {
    if (notification.depth != 0) return false;
    if (notification is ScrollStartNotification &&
        notification.dragDetails != null) {
      _transcriptUserScrolling = true;
      _followTranscript = false;
    } else if (notification is UserScrollNotification &&
        notification.direction != ScrollDirection.idle) {
      // Includes pointer-wheel scrolling as well as touch drags.
      _transcriptUserScrolling = true;
      _followTranscript = false;
    }
    if (_transcriptUserScrolling) {
      if (notification is ScrollUpdateNotification ||
          notification is ScrollEndNotification ||
          notification is UserScrollNotification &&
              notification.direction == ScrollDirection.idle) {
        _followTranscript = notification.metrics.extentAfter <= 48;
      }
      if (notification is ScrollEndNotification ||
          notification is UserScrollNotification &&
              notification.direction == ScrollDirection.idle) {
        _transcriptUserScrolling = false;
      }
    }
    return false;
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    m.setPhoneForeground(state == AppLifecycleState.resumed);
    if (state == AppLifecycleState.resumed) {
      unawaited(m.resumeForegroundConnection());
    }
  }

  @override
  void dispose() {
    widget.agentRenderer?.unbind();
    WidgetsBinding.instance.removeObserver(this);
    m.removeListener(changed);
    ticker?.cancel();
    text.dispose();
    search.dispose();
    idleMinutesFocus.dispose();
    idleMinutes.dispose();
    transcriptScroll.dispose();
    historyScroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (widget.agentRenderer != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) widget.agentRenderer?.recordFrame();
      });
    }
    final wide = MediaQuery.sizeOf(context).width >= 900;
    return Scaffold(
      appBar: AppBar(
        backgroundColor: ink,
        toolbarHeight: wide ? 80 : 64,
        title: Row(
          children: [
            Container(
              width: 42,
              height: 46,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: rose,
                borderRadius: BorderRadius.circular(5),
              ),
              child: const Text(
                '墨',
                style: TextStyle(fontFamily: 'KaiTi', fontSize: 24),
              ),
            ),
            const SizedBox(width: 14),
            if (wide)
              const Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '语音陪伴助手',
                    style: TextStyle(
                      fontFamily: 'KaiTi',
                      fontSize: 26,
                      letterSpacing: 3,
                    ),
                  ),
                  Text('语音陪伴', style: TextStyle(fontSize: 11, color: jade)),
                ],
              )
            else
              const Expanded(
                child: Text(
                  '语音陪伴助手',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontFamily: 'KaiTi', fontSize: 22),
                ),
              ),
          ],
        ),
        actions: [
          if (wide)
            Padding(
              padding: const EdgeInsets.all(16),
              child: Chip(
                avatar: Icon(
                  m.connected ? Icons.verified_outlined : Icons.cloud_off,
                  size: 17,
                ),
                label: Text(m.currentServiceLabel),
              ),
            ),
          IconButton(
            tooltip: '费用看板',
            icon: const Icon(Icons.pie_chart_outline),
            onPressed: m.usageOpening
                ? null
                : () => m.openUsageDashboard(
                    (uri) =>
                        launchUrl(uri, mode: LaunchMode.externalApplication),
                  ),
          ),
          IconButton(
            tooltip: '梦境记录',
            icon: const CompanionIcon(CompanionSymbol.dreamJournal),
            onPressed: () => showDreams(context),
          ),
          const SizedBox(width: 12),
        ],
      ),
      body: SafeArea(
        child: Column(
          children: [
            if (m.localDesktop) modeBar(),
            if (m.offlineMemoryMode && !m.connected)
              const Padding(
                padding: EdgeInsets.all(12),
                child: Text(
                  '离线保全副本 · 只读；聊天和修改请连接服务器',
                  style: TextStyle(color: jade),
                ),
              ),
            if (m.error != null)
              MaterialBanner(
                backgroundColor: const Color(0xff43292c),
                content: SelectableText(m.error!),
                actions: [
                  TextButton(
                    onPressed: () {
                      m.error = null;
                      m.update();
                    },
                    child: const Text('知道了'),
                  ),
                ],
              ),
            Expanded(
              child: !m.connected && !m.calling && !m.offlineMemoryMode
                  ? connectPage()
                  : IndexedStack(
                      index: page,
                      children: [
                        callPage(wide),
                        memoryPage(),
                        historyPage(),
                        settingsPage(),
                      ],
                    ),
            ),
          ],
        ),
      ),
      bottomNavigationBar: !m.connected && !m.offlineMemoryMode
          ? null
          : NavigationBar(
              selectedIndex: page,
              onDestinationSelected: (i) => setState(() {
                page = i;
                search.clear();
              }),
              backgroundColor: const Color(0xff14201b),
              indicatorColor: const Color(0xff2c4238),
              destinations: const [
                NavigationDestination(
                  icon: Icon(Icons.phone_outlined),
                  label: '通话',
                ),
                NavigationDestination(
                  icon: Icon(Icons.bookmark_border),
                  label: '记忆',
                ),
                NavigationDestination(icon: Icon(Icons.history), label: '旧话'),
                NavigationDestination(icon: Icon(Icons.tune), label: '设置'),
              ],
            ),
    );
  }

  Widget connectPage() => Center(
    child: SingleChildScrollView(
      padding: const EdgeInsets.all(28),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 520),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text(
              '连接共同的服务器',
              style: TextStyle(fontFamily: 'KaiTi', fontSize: 38),
            ),
            const SizedBox(height: 16),
            const Text(
              '电脑和手机共用服务器里的聊天、人设、记忆和提示词。断网时可查看只读保全副本，电脑不会另行启动聊天资料库。',
              style: TextStyle(color: jade, height: 1.8),
            ),
            const SizedBox(height: 28),
            ConnectionForm(model: m),
            if (m.memoryBackupVisible)
              MemoryBackupCard(
                model: m,
                onOpenOffline: () async {
                  if (await m.openOfflineMemory() && mounted) {
                    setState(() => page = 1);
                  }
                },
              ),
          ],
        ),
      ),
    ),
  );
  Widget callPage(bool wide) {
    if (m.hosting) return serverPage();
    final elapsed = m.startedAt > 0
        ? (DateTime.now().millisecondsSinceEpoch - m.startedAt) ~/ 1000
        : 0;
    final timer =
        '${(elapsed ~/ 60).toString().padLeft(2, '0')}:${(elapsed % 60).toString().padLeft(2, '0')}';
    if (!wide) return phoneCallPage(timer);
    final hero = Column(
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        SizedBox(
          width: (wide ? 174 : 108) + 56,
          height: (wide ? 174 : 108) + 56,
          child: ValueListenableBuilder<double>(
            valueListenable: m.audioLevel,
            builder: (_, level, avatar) => OverflowBox(
              maxWidth: (wide ? 174 : 108) + 84,
              maxHeight: (wide ? 174 : 108) + 84,
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 150),
                padding: EdgeInsets.all(28 + level * 14),
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  border: Border.all(
                    color: jade.withValues(alpha: 0.12 + level * 0.3),
                  ),
                ),
                child: avatar,
              ),
            ),
            child: Container(
              width: wide ? 174 : 108,
              height: wide ? 174 : 108,
              alignment: Alignment.center,
              decoration: const BoxDecoration(
                shape: BoxShape.circle,
                color: paper,
                boxShadow: [
                  BoxShadow(
                    color: Color(0x2090b9a4),
                    blurRadius: 60,
                    spreadRadius: 20,
                  ),
                ],
              ),
              child: Text(
                '墨',
                style: TextStyle(
                  fontFamily: 'KaiTi',
                  fontSize: wide ? 90 : 60,
                  color: ink,
                ),
              ),
            ),
          ),
        ),
        const SizedBox(height: 30),
        Text(
          m.sleepMode ? '☾  睡前陪伴' : '与你相伴',
          style: const TextStyle(color: jade, fontSize: 13),
        ),
        const SizedBox(height: 14),
        Text(
          m.calling
              ? (m.callState == 'connecting'
                    ? '正在接通'
                    : m.callState == 'closing'
                    ? '正在挂断'
                    : m.stage.isNotEmpty
                    ? m.stage
                    : '助手正在听')
              : '今晚还没有通话',
          textAlign: TextAlign.center,
          style: TextStyle(
            fontFamily: 'KaiTi',
            fontSize: wide ? 36 : 26,
            letterSpacing: 2,
          ),
        ),
        const SizedBox(height: 12),
        Text(
          m.calling ? timer : '等待通话',
          style: const TextStyle(color: jade),
        ),
        const SizedBox(height: 24),
        Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Semantics(
              label: m.calling ? '挂断通话' : '开始通话',
              button: true,
              child: FilledButton(
                style: FilledButton.styleFrom(
                  backgroundColor: m.calling ? rose : jade,
                  foregroundColor: ink,
                  shape: const CircleBorder(),
                  padding: const EdgeInsets.all(24),
                ),
                onPressed: !m.connected || m.callState == 'closing' || m.sending
                    ? null
                    : () => m.calling ? m.stopCall() : m.startCall(),
                child: Icon(
                  m.calling ? Icons.call_end : Icons.call_outlined,
                  size: 30,
                ),
              ),
            ),
            const SizedBox(width: 18),
            IconButton.filledTonal(
              tooltip: '睡前模式',
              isSelected: m.sleepMode,
              onPressed: () {
                m.sleepMode = !m.sleepMode;
                unawaited(m.saveSettings());
              },
              icon: const Icon(Icons.dark_mode_outlined),
              selectedIcon: const Icon(Icons.dark_mode),
            ),
          ],
        ),
        const SizedBox(height: 18),
        ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 380),
          child: speechVolumeControl(compact: true),
        ),
      ],
    );
    final conversation = Card(
      margin: EdgeInsets.zero,
      child: Column(
        children: [
          const Padding(
            padding: EdgeInsets.symmetric(horizontal: 22, vertical: 16),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text('此刻', style: TextStyle(fontFamily: 'KaiTi', fontSize: 24)),
                Text('最近的对话', style: TextStyle(color: jade, fontSize: 12)),
              ],
            ),
          ),
          const Divider(height: 1),
          Expanded(
            child: NotificationListener<ScrollNotification>(
              onNotification: transcriptScrolled,
              child: ListView.builder(
                controller: transcriptScroll,
                padding: const EdgeInsets.all(16),
                itemCount: m.messages.length,
                itemBuilder: (_, i) => message(m.messages[i]),
              ),
            ),
          ),
          if (m.sending)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Row(
                children: [
                  const SizedBox(
                    width: 12,
                    height: 12,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      m.stage.isEmpty ? '助手正在想' : m.stage,
                      style: const TextStyle(color: jade, fontSize: 12),
                    ),
                  ),
                  TextButton(
                    onPressed: m.cancelMessage,
                    child: const Text('停止'),
                  ),
                ],
              ),
            ),
          const Divider(height: 1),
          Padding(
            padding: const EdgeInsets.all(12),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                Expanded(
                  child: TextField(
                    controller: text,
                    minLines: 1,
                    maxLines: 5,
                    enabled: m.connected && !m.calling,
                    decoration: InputDecoration(
                      hintText: m.calling ? '通话中，可直接开口' : '也可以先打字告诉助手……',
                      contentPadding: const EdgeInsets.all(14),
                    ),
                    onSubmitted: (_) => send(),
                  ),
                ),
                const SizedBox(width: 8),
                IconButton.filled(
                  tooltip: '发送',
                  onPressed: !m.connected || m.sending || m.calling
                      ? null
                      : send,
                  icon: const Icon(Icons.send_outlined),
                ),
              ],
            ),
          ),
        ],
      ),
    );
    if (wide) {
      return Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 1250),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(32, 30, 32, 30),
            child: Row(
              children: [
                Expanded(flex: 6, child: hero),
                const SizedBox(width: 50),
                Expanded(flex: 5, child: conversation),
              ],
            ),
          ),
        ),
      );
    }
    return LayoutBuilder(
      builder: (_, c) => Column(
        children: [
          SizedBox(
            height: (c.maxHeight - 220).clamp(
              0.0,
              c.maxHeight > 640 ? 340.0 : 260.0,
            ),
            child: FittedBox(
              fit: BoxFit.scaleDown,
              child: SizedBox(width: 360, child: hero),
            ),
          ),
          Expanded(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 0, 14, 12),
              child: conversation,
            ),
          ),
        ],
      ),
    );
  }

  Widget phoneCallPage(String timer) {
    final bedside = m.phoneCallLayout == PhoneCallLayout.bedside;
    final showConversation = !bedside || _bedsideConversation;
    final status = m.calling
        ? (m.callState == 'connecting'
              ? '正在接通'
              : m.callState == 'closing'
              ? '正在挂断'
              : m.stage.isNotEmpty
              ? m.stage
              : '助手正在听')
        : '今晚还没有通话';
    return ColoredBox(
      color: ink,
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
            child: Row(
              key: const ValueKey('phone-status-header'),
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        status,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(color: paper, fontSize: 16),
                      ),
                      Text(
                        m.calling ? timer : '等待通话',
                        style: const TextStyle(color: jade, fontSize: 12),
                      ),
                    ],
                  ),
                ),
                IconButton(
                  key: const ValueKey('phone-layout-switch'),
                  tooltip: bedside ? '切换到对话优先布局' : '切换到枕边布局',
                  onPressed: () => unawaited(
                    m.setPhoneCallLayout(
                      bedside
                          ? PhoneCallLayout.conversation
                          : PhoneCallLayout.bedside,
                    ),
                  ),
                  icon: bedside
                      ? const Icon(Icons.chat_bubble_outline)
                      : const CompanionIcon(CompanionSymbol.pillow),
                ),
              ],
            ),
          ),
          SizedBox(
            height: 48,
            child: bedside
                ? TextButton(
                    onPressed: () => setState(
                      () => _bedsideConversation = !_bedsideConversation,
                    ),
                    child: Text(
                      _bedsideConversation ? '收起最近对话' : '展开最近对话',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  )
                : const Center(
                    child: Text(
                      '对话优先',
                      style: TextStyle(color: jade, fontSize: 12),
                    ),
                  ),
          ),
          Expanded(
            child: Stack(
              fit: StackFit.expand,
              children: [
                Positioned.fill(
                  child: ColoredBox(
                    color: bedside ? const Color(0xff060d0b) : ink,
                  ),
                ),
                // Keep exactly one mounted list at the same size in both modes.
                // Offstage hides painting/touch only; its ScrollPosition survives.
                Offstage(
                  offstage: !showConversation,
                  child: NotificationListener<ScrollNotification>(
                    onNotification: transcriptScrolled,
                    child: ListView.builder(
                      key: const ValueKey('phone-transcript'),
                      controller: transcriptScroll,
                      padding: const EdgeInsets.all(16),
                      itemCount: m.messages.length,
                      itemBuilder: (_, i) => message(m.messages[i]),
                    ),
                  ),
                ),
                if (!showConversation)
                  LayoutBuilder(
                    builder: (_, constraints) => SingleChildScrollView(
                      child: ConstrainedBox(
                        constraints: BoxConstraints(
                          minHeight: constraints.maxHeight,
                        ),
                        child: Center(
                          child: Padding(
                            padding: const EdgeInsets.all(20),
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Container(
                                  width: 112,
                                  height: 112,
                                  alignment: Alignment.center,
                                  decoration: BoxDecoration(
                                    shape: BoxShape.circle,
                                    border: Border.all(
                                      color: jade.withValues(alpha: .25),
                                    ),
                                  ),
                                  child: const Text(
                                    '墨',
                                    style: TextStyle(
                                      fontFamily: 'KaiTi',
                                      fontSize: 40,
                                      color: jade,
                                    ),
                                  ),
                                ),
                                const SizedBox(height: 20),
                                const Text(
                                  '枕边',
                                  style: TextStyle(
                                    fontFamily: 'KaiTi',
                                    fontSize: 28,
                                    color: paper,
                                  ),
                                ),
                                const SizedBox(height: 8),
                                Text(
                                  status,
                                  textAlign: TextAlign.center,
                                  style: const TextStyle(
                                    color: jade,
                                    fontSize: 16,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
          if (m.sending)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      m.stage.isEmpty ? '助手正在想' : m.stage,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(color: jade, fontSize: 12),
                    ),
                  ),
                  TextButton(
                    onPressed: m.cancelMessage,
                    child: const Text('停止'),
                  ),
                ],
              ),
            ),
          Container(
            key: const ValueKey('phone-action-rail'),
            width: double.infinity,
            padding: const EdgeInsets.symmetric(vertical: 12),
            decoration: BoxDecoration(
              color: const Color(0xff101d18),
              border: Border(
                top: BorderSide(color: jade.withValues(alpha: .14)),
              ),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 20),
                  child: speechVolumeControl(compact: true),
                ),
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    IconButton.filled(
                      key: const ValueKey('phone-call-button'),
                      tooltip: m.calling ? '挂断通话' : '开始通话',
                      style: IconButton.styleFrom(
                        minimumSize: const Size(64, 64),
                        backgroundColor: m.calling ? rose : jade,
                        foregroundColor: ink,
                      ),
                      onPressed:
                          !m.connected || m.callState == 'closing' || m.sending
                          ? null
                          : () => m.calling ? m.stopCall() : m.startCall(),
                      icon: Icon(
                        m.calling ? Icons.call_end : Icons.call_outlined,
                        size: 30,
                      ),
                    ),
                    const SizedBox(width: 20),
                    IconButton.filledTonal(
                      key: const ValueKey('phone-sleep-button'),
                      tooltip: '睡前模式',
                      isSelected: m.sleepMode,
                      onPressed: () {
                        m.sleepMode = !m.sleepMode;
                        unawaited(m.saveSettings());
                      },
                      icon: const Icon(Icons.dark_mode_outlined),
                      selectedIcon: const Icon(Icons.dark_mode),
                    ),
                  ],
                ),
              ],
            ),
          ),
          if (!m.calling)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: text,
                      minLines: 1,
                      maxLines: 3,
                      enabled: m.connected,
                      decoration: const InputDecoration(
                        hintText: '也可以先打字告诉助手……',
                      ),
                      onSubmitted: (_) => send(),
                    ),
                  ),
                  const SizedBox(width: 8),
                  IconButton.filled(
                    tooltip: '发送',
                    onPressed: !m.connected || m.sending ? null : send,
                    icon: const Icon(Icons.send_outlined),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  void send() {
    if (!m.connected) return;
    final value = text.text.trim();
    if (value.isEmpty) return;
    text.clear();
    unawaited(m.send(value));
  }

  Widget message(Map<String, dynamic> item) {
    final user = item['role'] == 'user';
    final content = '${item['content'] ?? ''}';
    return Align(
      alignment: user ? Alignment.centerRight : Alignment.centerLeft,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 620),
        child: Padding(
          padding: const EdgeInsets.only(bottom: 18),
          child: Column(
            crossAxisAlignment: user
                ? CrossAxisAlignment.end
                : CrossAxisAlignment.start,
            children: [
              Text(
                user ? '用户' : '助手',
                style: const TextStyle(fontSize: 11, color: jade),
              ),
              const SizedBox(height: 6),
              Container(
                padding: const EdgeInsets.all(15),
                decoration: BoxDecoration(
                  color: user
                      ? const Color(0xff30443a)
                      : const Color(0xff25352d),
                  borderRadius: BorderRadius.circular(16),
                ),
                child: MarkdownBody(
                  data: content.isEmpty ? '……' : content,
                  selectable: true,
                  onTapLink: (_, url, _) => openLink(url),
                  styleSheet: MarkdownStyleSheet(
                    p: const TextStyle(height: 1.8, fontSize: 15),
                  ),
                ),
              ),
              if (item['incomplete'] == true && !m.sending)
                const Padding(
                  padding: EdgeInsets.only(top: 5),
                  child: Text(
                    '未完成',
                    style: TextStyle(fontSize: 11, color: rose),
                  ),
                ),
              if (item['sources'] is List &&
                  (item['sources'] as List).isNotEmpty)
                ExpansionTile(
                  tilePadding: EdgeInsets.zero,
                  title: Text(
                    '${(item['sources'] as List).length} 个来源',
                    style: const TextStyle(fontSize: 12, color: jade),
                  ),
                  children: [
                    for (final source in item['sources'])
                      ListTile(
                        dense: true,
                        title: Text('${source['title']}', maxLines: 2),
                        subtitle: Text('${source['url']}', maxLines: 1),
                        onTap: () => openLink('${source['url']}'),
                      ),
                  ],
                ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> openLink(String? url) async {
    final uri = Uri.tryParse(url ?? '');
    if (uri != null && ['https', 'http'].contains(uri.scheme)) {
      await launchUrl(uri, mode: LaunchMode.externalApplication);
    }
  }

  Widget bounded(Widget child) => Center(
    child: ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 1000),
      child: child,
    ),
  );
  Widget memoryPage() => bounded(
    MemoryView(
      readOnly: !m.connected,
      memories: m.memories,
      sortMode: m.memorySortMode,
      sortOrder: m.memorySortOrder,
      onSortChanged: (mode, order) => m.setMemorySort(mode: mode, order: order),
      onImport: () => editText('导入记忆', '', m.importMemories),
      onRefresh: () {
        if (m.connected) m.refreshAll();
      },
      onEdit: editMemory,
      onHistory: showRevisions,
      onDelete: deleteMemory,
      onSource: showMemorySource,
    ),
  );

  Future<void> showMemorySource(Map<String, dynamic> source) async {
    final id = int.tryParse('${source['turnId'] ?? ''}');
    Map<String, dynamic>? original;
    String? failure;
    try {
      if (id != null && !m.offlineMemoryMode) {
        final result = await m.api.history(limit: 1, beforeId: id + 1);
        for (final value in result['turns'] as List? ?? []) {
          if (value is Map &&
              '${value['id']}' == '$id' &&
              (source['sessionId'] == null ||
                  value['sessionId'] == source['sessionId'])) {
            original = Map<String, dynamic>.from(value);
          }
        }
      }
      if (original == null && !m.offlineMemoryMode) {
        failure = '未找到匹配的来源消息；下方保留记录中的原话。';
      }
    } catch (e) {
      failure = '来源消息暂时无法读取；下方保留记录中的原话。';
    }
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: const Text('来源消息'),
        content: SizedBox(
          width: 600,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '会话：${source['sessionId'] ?? '未记录'} · 消息：${source['turnId'] ?? '未记录'}',
                ),
                if (failure != null)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 12),
                    child: Text(failure),
                  ),
                SelectableText(
                  '${original?['content'] ?? source['original'] ?? source['quote'] ?? '原句未记录'}',
                ),
                if (original != null && source['quote'] != null) ...[
                  const Divider(),
                  const Text('记忆引用片段'),
                  SelectableText('${source['quote']}'),
                ],
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog),
            child: const Text('关闭'),
          ),
        ],
      ),
    );
  }

  Widget historyPage() => bounded(
    Column(
      children: [
        Padding(
          padding: const EdgeInsets.all(22),
          child: Row(
            children: [
              Text(
                '旧话 · ${m.historyTotal}',
                style: const TextStyle(fontFamily: 'KaiTi', fontSize: 28),
              ),
              const Spacer(),
              TextButton(onPressed: latestHistory, child: const Text('回到最新')),
              IconButton(
                tooltip: '刷新',
                onPressed: m.refreshAll,
                icon: const Icon(Icons.refresh),
              ),
            ],
          ),
        ),
        Expanded(
          child: PrimaryScrollController(
            controller: historyScroll,
            child: NotificationListener<ScrollNotification>(
              onNotification: historyScrolled,
              child: ListView.builder(
                key: const ValueKey('history-list'),
                primary: true,
                padding: const EdgeInsets.all(22),
                itemCount: _historyWindow.length + 1,
                itemBuilder: (_, i) {
                  if (i == _historyWindow.length) {
                    return m.historyMore
                        ? TextButton(
                            onPressed: m.loading ? null : m.loadOlder,
                            child: const Text('更早的对话'),
                          )
                        : const SizedBox.shrink();
                  }
                  final turn = _historyWindow[i];
                  return KeyedSubtree(
                    key: ValueKey('history-turn-${turn['id']}'),
                    child: message(turn),
                  );
                },
              ),
            ),
          ),
        ),
      ],
    ),
  );
  Widget modeBar() => Padding(
    padding: const EdgeInsets.fromLTRB(24, 8, 24, 12),
    child: Wrap(
      spacing: 20,
      runSpacing: 10,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        SegmentedButton<bool>(
          segments: const [
            ButtonSegment(
              value: false,
              label: Text('原生模式'),
              icon: Icon(Icons.computer),
            ),
            ButtonSegment(
              value: true,
              label: Text('服务器模式'),
              icon: Icon(Icons.phone_android),
            ),
          ],
          selected: {m.hosting},
          onSelectionChanged: m.modeChanging || m.calling || m.sending
              ? null
              : (selected) => unawaited(m.setServerMode(selected.single)),
        ),
        Text(
          m.modeChanging
              ? '正在切换……'
              : m.hosting
              ? '手机通话 · 电脑可以静音和熄屏，请先挂断再切回原生'
              : m.calling
              ? '通话结束后可以切换模式'
              : '使用电脑麦克风与扬声器',
          style: const TextStyle(color: jade, fontSize: 12),
        ),
      ],
    ),
  );

  Widget serverPage() => bounded(
    SingleChildScrollView(
      padding: const EdgeInsets.all(28),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ServerCredentialCard(model: m),
          const SizedBox(height: 18),
          SizedBox(
            height: 340,
            child: Card(
              margin: EdgeInsets.zero,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const Padding(
                    padding: EdgeInsets.symmetric(horizontal: 22, vertical: 16),
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Text(
                          '此刻',
                          style: TextStyle(fontFamily: 'KaiTi', fontSize: 24),
                        ),
                        Text(
                          '最近的对话',
                          style: TextStyle(color: jade, fontSize: 12),
                        ),
                      ],
                    ),
                  ),
                  const Divider(height: 1),
                  Expanded(
                    child: NotificationListener<ScrollNotification>(
                      onNotification: transcriptScrolled,
                      child: ListView.builder(
                        controller: transcriptScroll,
                        padding: const EdgeInsets.all(16),
                        itemCount: m.messages.length,
                        itemBuilder: (_, i) => message(m.messages[i]),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 18),
          const Text(
            '电脑可以静音、关闭显示器或收进托盘，保持开机即可。手机自动挂断后会断开连接、停止待连接服务。',
            textAlign: TextAlign.center,
            style: TextStyle(color: jade, height: 1.8),
          ),
          const SizedBox(height: 18),
          Center(
            child: TextButton.icon(
              onPressed: m.modeChanging ? null : m.refreshLanHost,
              icon: const Icon(Icons.refresh),
              label: const Text('刷新状态'),
            ),
          ),
        ],
      ),
    ),
  );

  Widget settingsPage() => bounded(
    ListView(
      padding: const EdgeInsets.all(24),
      children: [
        const Text(
          '陪伴的方式',
          style: TextStyle(fontFamily: 'KaiTi', fontSize: 32),
        ),
        const SizedBox(height: 20),
        setting(
          '当前服务',
          m.currentServiceLabel,
          IconButton(
            tooltip: '更换连接',
            onPressed: m.calling || m.sending
                ? null
                : () => showDialog(
                    context: context,
                    builder: (_) => AlertDialog(
                      title: const Text('连接服务'),
                      content: SizedBox(
                        width: 480,
                        child: ConnectionForm(
                          model: m,
                          onConnected: () => Navigator.pop(context),
                        ),
                      ),
                    ),
                  ),
            icon: const Icon(Icons.link),
          ),
        ),
        if (m.memoryBackupVisible) MemoryBackupCard(model: m),
        setting(
          '聊天与搜索',
          'DeepSeek Flash · 官方 Search / Fetch',
          const Icon(Icons.verified_outlined, color: jade),
        ),
        if (m.connectedApi != null)
          SpeechSettingsCard(
            api: m.connectedApi!,
            callActive: m.calling || m.sending || m.hosting,
          )
        else
          setting(
            '语音',
            '豆包识别 · ${(m.health?['speech'] as Map?)?['voiceName'] ?? '云端语音'}',
            const Icon(Icons.graphic_eq, color: jade),
          ),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(18),
            child: speechVolumeControl(),
          ),
        ),
        setting(
          '提示词管理',
          '集中查看、编辑与恢复；电脑和手机共用当前服务',
          TextButton(
            onPressed: !m.connected
                ? null
                : () => Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => PromptManagementPage(model: m),
                    ),
                  ),
            child: const Text('管理'),
          ),
        ),
        setting(
          '人设',
          m.personaHasLocalDraft
              ? '正在显示本机草稿；待同步或冲突请在完整副本面板核对'
              : m.offlineMemoryMode
              ? '离线保全副本只读；连接服务器后修改'
              : '当前服务端人设，电脑和手机共用',
          TextButton(
            onPressed: m.connected ? editPersona : null,
            child: const Text('编辑'),
          ),
        ),
        setting(
          '助手的成长',
          '回看相处中的回应、变化和实际保存的内容',
          TextButton(
            onPressed: !m.connected
                ? null
                : () => Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => GrowthActivityPage(api: m.api),
                    ),
                  ),
            child: const Text('查看'),
          ),
        ),
        setting(
          '年龄与亲密设定',
          '手动编辑正文，管理自动修改权限',
          TextButton(
            onPressed: !m.connected
                ? null
                : () {
                    final service = m.api;
                    Navigator.of(context).push(
                      MaterialPageRoute<void>(
                        builder: (_) => OwnerPromptPage(api: service),
                      ),
                    );
                  },
            child: const Text('管理'),
          ),
        ),
        setting(
          '短期上下文',
          '1–500 轮；当前通话完整保留',
          SizedBox(
            width: 90,
            child: TextFormField(
              initialValue: '${m.contextRounds}',
              keyboardType: TextInputType.number,
              onFieldSubmitted: (v) {
                m.contextRounds = (int.tryParse(v) ?? 50).clamp(1, 500);
                unawaited(m.saveSettings());
              },
            ),
          ),
        ),
        toggle('睡前模式', '声音和提示音会更轻柔', m.sleepMode, (v) {
          m.sleepMode = v;
        }),
        interruptionSetting(),
        idleEndSetting(),
        toggle('实时语音提示音', '通话接通、助手说完、说话结束和搜索等待', m.cues['enabled'] == true, (
          v,
        ) {
          m.cues['enabled'] = v;
        }),
        toggle('接通与助手说完', '首次接通及助手自然播完后提示', m.cues['readyEnabled'] == true, (
          v,
        ) {
          m.cues['readyEnabled'] = v;
        }),
        toggle('说话结束', '话语提交识别后轻声确认', m.cues['endEnabled'] == true, (v) {
          m.cues['endEnabled'] = v;
        }),
        slider('提示音音量', 'volume'),
        toggle('搜索等待音', '快速搜索与深度阅读使用不同节奏', m.cues['searchEnabled'] == true, (
          v,
        ) {
          m.cues['searchEnabled'] = v;
        }),
        slider('搜索音量', 'searchVolume'),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(20),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('试听提示音', style: TextStyle(fontSize: 20)),
                const SizedBox(height: 8),
                const Text(
                  '使用当前音量和睡前设置；试听不打开麦克风。',
                  style: TextStyle(color: jade),
                ),
                const SizedBox(height: 16),
                Wrap(
                  spacing: 10,
                  runSpacing: 10,
                  children: [
                    for (final item in const [
                      ('connected', '连上通话'),
                      ('ready', '助手说完'),
                      ('end', '说话结束'),
                      ('search-quick', '快速搜索'),
                      ('search-deep', '深度阅读'),
                    ])
                      OutlinedButton.icon(
                        onPressed: m.calling || m.hosting || m.modeChanging
                            ? null
                            : () => m.previewCue(item.$1),
                        icon: const Icon(Icons.play_arrow),
                        label: Text(item.$2),
                      ),
                  ],
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 16),
        RecoverySettingsCard(model: m),
        Text(
          '语音陪伴助手 $productVersion · ${(m.health?['runtime'] as Map?)?['mode'] ?? '已连接'}',
          style: const TextStyle(color: jade, fontSize: 12),
        ),
        if (Platform.isWindows)
          TextButton.icon(
            onPressed: () async {
              try {
                await m.shutdown();
              } finally {
                await const MethodChannel('sumoer/lifecycle')
                    .invokeMethod('completeExit');
              }
            },
            icon: const Icon(Icons.power_settings_new),
            label: const Text('结束通话并退出'),
          ),
      ],
    ),
  );
  void saveIdleMinutes() {
    if (!mounted || !m.autoEnd) return;
    final raw = idleMinutes.text.trim();
    final minutes = RegExp(r'^\d+$').hasMatch(raw) ? int.tryParse(raw) : null;
    if (minutes == null || minutes < 1 || minutes > 120) {
      setState(() => idleMinutesError = '请输入1–120之间的整数分钟');
      return;
    }
    setState(() => idleMinutesError = null);
    if (m.autoEndMinutes != minutes) {
      m.autoEndMinutes = minutes;
      unawaited(m.saveSettings());
    }
  }

  Widget speechVolumeControl({bool compact = false}) {
    final percent = (m.speechVolume * 100).round();
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Icon(
              percent == 0
                  ? Icons.volume_off_outlined
                  : Icons.volume_up_outlined,
              size: 20,
              color: jade,
            ),
            const SizedBox(width: 8),
            const Expanded(child: Text('语音音量')),
            Text('$percent%', style: const TextStyle(color: jade)),
          ],
        ),
        Slider(
          key: ValueKey(
            'speech-volume-slider-${compact ? 'call' : 'settings'}',
          ),
          value: m.speechVolume.clamp(0.0, 3.0),
          min: 0,
          max: 3,
          divisions: 60,
          label: percent == 0 ? '静音' : '$percent%',
          semanticFormatterCallback: (value) =>
              '语音音量 ${(value * 100).round()}%',
          onChanged: (value) => unawaited(m.setSpeechVolume(value)),
        ),
        if (!compact)
          const Text(
            '100% 为原始音量，超过后增强。只调节助手说话的声音，提示音单独设置；保存在当前设备。',
            style: TextStyle(color: jade, fontSize: 12, height: 1.6),
          ),
      ],
    );
  }

  Widget interruptionSetting() {
    const modes = {
      'sensitive': ('灵敏', '轻声或较短的插话也容易触发，周围杂音也可能让助手暂停。'),
      'balanced': ('均衡', '兼顾插话响应与抗干扰，适合安静环境中的日常陪聊。'),
      'noiseResistant': ('抗干扰', '更能过滤短促杂音；轻声或很短的插话可能需要说得更完整。'),
    };
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(18),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('打断灵敏度', style: TextStyle(fontSize: 17)),
            const SizedBox(height: 6),
            const Text(
              '选择你开口后，助手多快停下来听。',
              style: TextStyle(color: jade, fontSize: 12),
            ),
            const SizedBox(height: 14),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: modes.entries
                  .map(
                    (mode) => ChoiceChip(
                      label: Text(mode.value.$1),
                      selected: m.interruptionSensitivity == mode.key,
                      onSelected: (selected) {
                        if (!selected) return;
                        m.interruptionSensitivity = mode.key;
                        unawaited(m.saveSettings());
                      },
                    ),
                  )
                  .toList(),
            ),
            const SizedBox(height: 10),
            Text(
              (modes[m.interruptionSensitivity] ?? modes['sensitive']!).$2,
              style: const TextStyle(fontSize: 13, height: 1.6),
            ),
            const SizedBox(height: 8),
            const Text(
              '默认灵敏，保留当前的打断方式。保存在当前设备。',
              style: TextStyle(color: jade, fontSize: 12),
            ),
          ],
        ),
      ),
    );
  }

  Widget idleEndSetting() => Card(
    child: Padding(
      padding: const EdgeInsets.all(18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Expanded(
                child: Text('无声后自动结束', style: TextStyle(fontSize: 17)),
              ),
              Switch(
                key: const Key('autoEndEnabled'),
                value: m.autoEnd,
                onChanged: (enabled) {
                  m.autoEnd = enabled;
                  if (!enabled) {
                    idleMinutesError = null;
                    idleMinutes.text = '${m.autoEndMinutes}';
                  }
                  unawaited(m.saveSettings());
                },
              ),
            ],
          ),
          const Text(
            '连续没有识别到你的话时，自动挂断并停止待连接。',
            style: TextStyle(color: jade, fontSize: 12, height: 1.6),
          ),
          const SizedBox(height: 16),
          Row(
            children: [
              SizedBox(
                width: 100,
                child: TextField(
                  key: const Key('autoEndMinutes'),
                  controller: idleMinutes,
                  focusNode: idleMinutesFocus,
                  enabled: m.autoEnd,
                  keyboardType: TextInputType.number,
                  textInputAction: TextInputAction.done,
                  textAlign: TextAlign.center,
                  decoration: const InputDecoration(labelText: '结束时间'),
                  onSubmitted: (_) => saveIdleMinutes(),
                  onChanged: (_) {
                    if (idleMinutesError != null) {
                      setState(() => idleMinutesError = null);
                    }
                  },
                ),
              ),
              const SizedBox(width: 12),
              const Expanded(child: Text('分钟后结束')),
            ],
          ),
          if (idleMinutesError != null)
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Text(
                idleMinutesError!,
                style: const TextStyle(color: Colors.redAccent, fontSize: 12),
              ),
            ),
          const SizedBox(height: 10),
          const Text(
            '默认10分钟，可设为1–120分钟。输入后按完成保存。',
            style: TextStyle(color: jade, fontSize: 12),
          ),
          const SizedBox(height: 6),
          const Text(
            '助手说话和环境杂音不会重新计时。保存在当前设备。',
            style: TextStyle(color: jade, fontSize: 12),
          ),
        ],
      ),
    ),
  );
  Widget setting(String title, String detail, Widget action) => Card(
    child: Padding(
      padding: const EdgeInsets.all(18),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(title, style: const TextStyle(fontSize: 17)),
                const SizedBox(height: 6),
                Text(
                  detail,
                  style: const TextStyle(
                    color: jade,
                    fontSize: 12,
                    height: 1.6,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 14),
          action,
        ],
      ),
    ),
  );
  Widget toggle(
    String title,
    String detail,
    bool value,
    void Function(bool) set,
  ) => setting(
    title,
    detail,
    Switch(
      value: value,
      onChanged: (v) {
        set(v);
        unawaited(m.saveSettings());
      },
    ),
  );
  Widget slider(String title, String key) => setting(
    title,
    '${((m.cues[key] as num) * 100).round()}%',
    SizedBox(
      width: 150,
      child: Slider(
        value: (m.cues[key] as num).toDouble().clamp(0, 1),
        onChanged: (v) {
          m.cues[key] = v;
          unawaited(m.saveSettings());
        },
      ),
    ),
  );

  Future<void> editPersona() async {
    if (!await m.refreshPersona() || !mounted) return;
    final initial = m.persona;
    final store = m.memorySyncStoreId;
    final source = m.personaEditSource;
    await editText(
      '助手的人设',
      initial,
      (value) => m.savePersona(
        value,
        baseContent: initial,
        expectedStoreId: store,
        expectedSource: source,
      ),
    );
  }

  Future<void> _editorDialog({
    required BuildContext context,
    required WidgetBuilder builder,
  }) async {
    final route = DialogRoute<void>(context: context, builder: builder);
    await Navigator.of(context).push(route);
    // Text fields remain mounted during the closing animation.
    await route.completed;
  }

  Future<void> editMemory(Map<String, dynamic> card) async {
    final original = Map<String, dynamic>.from(
      jsonDecode(jsonEncode(card)) as Map,
    );
    final baseVersion = (original['record']?['version'] as num?)?.toInt();
    final store = m.memorySyncStoreId;
    final title = TextEditingController(text: '${card['title'] ?? ''}'),
        content = TextEditingController(
          text: '${card['content'] ?? card['memory'] ?? ''}',
        );
    String kind = '${card['kind'] ?? 'fact'}';
    bool saving = false;
    String? failure;
    await _editorDialog(
      context: context,
      builder: (dialog) => StatefulBuilder(
        builder: (context, set) => AlertDialog(
          title: const Text('编辑记忆'),
          content: SizedBox(
            width: 520,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  TextField(
                    controller: title,
                    decoration: const InputDecoration(labelText: '标题'),
                  ),
                  const SizedBox(height: 12),
                  DropdownButtonFormField<String>(
                    initialValue: kind,
                    items: const [
                      DropdownMenuItem(value: 'fact', child: Text('事实')),
                      DropdownMenuItem(value: 'preference', child: Text('偏好')),
                      DropdownMenuItem(value: 'interaction', child: Text('相处')),
                      DropdownMenuItem(value: 'rule', child: Text('规则')),
                    ],
                    onChanged: (v) => kind = v ?? 'fact',
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: content,
                    minLines: 4,
                    maxLines: 12,
                    decoration: const InputDecoration(labelText: '内容'),
                  ),
                  if (failure != null)
                    Text(failure!, style: const TextStyle(color: rose)),
                ],
              ),
            ),
          ),
          actions: [
            TextButton(
              onPressed: saving ? null : () => Navigator.pop(dialog),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: saving
                  ? null
                  : () async {
                      set(() => saving = true);
                      final ok = await m.saveMemory(
                        '${original['id']}',
                        title.text,
                        content.text,
                        kind,
                        baseVersion: baseVersion,
                        baseCard: original,
                        expectedStoreId: store,
                      );
                      if (!dialog.mounted) return;
                      if (ok) {
                        Navigator.pop(dialog);
                      } else {
                        set(() {
                          saving = false;
                          failure = m.error;
                        });
                      }
                    },
              child: Text(saving ? '保存中' : '保存'),
            ),
          ],
        ),
      ),
    );
    title.dispose();
    content.dispose();
  }

  Future<void> editText(
    String title,
    String initial,
    Future<bool> Function(String) save,
  ) async {
    final controller = TextEditingController(text: initial);
    bool busy = false;
    String? failure;
    await _editorDialog(
      context: context,
      builder: (dialog) => StatefulBuilder(
        builder: (context, set) => AlertDialog(
          title: Text(title),
          content: SizedBox(
            width: 600,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Flexible(
                  child: TextField(
                    controller: controller,
                    minLines: 6,
                    maxLines: 18,
                    decoration: const InputDecoration(
                      border: OutlineInputBorder(),
                    ),
                  ),
                ),
                if (failure != null)
                  Text(failure!, style: const TextStyle(color: rose)),
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: busy ? null : () => Navigator.pop(dialog),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: busy
                  ? null
                  : () async {
                      set(() => busy = true);
                      final ok = await save(controller.text);
                      if (!dialog.mounted) return;
                      if (ok) {
                        Navigator.pop(dialog);
                      } else {
                        set(() {
                          busy = false;
                          failure = m.error;
                        });
                      }
                    },
              child: Text(busy ? '保存中' : '保存'),
            ),
          ],
        ),
      ),
    );
    controller.dispose();
  }

  Future<void> deleteMemory(Map<String, dynamic> card) async {
    final original = Map<String, dynamic>.from(
      jsonDecode(jsonEncode(card)) as Map,
    );
    final baseVersion = (original['record']?['version'] as num?)?.toInt();
    final store = m.memorySyncStoreId;
    final yes = await showDialog<bool>(
      context: context,
      builder: (_) => AlertDialog(
        title: const Text('删除这条记忆？'),
        content: Text('${card['title'] ?? card['memory']}'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('保留'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (yes == true) {
      await m.deleteMemory(
        '${original['id']}',
        baseVersion: baseVersion,
        baseCard: original,
        expectedStoreId: store,
      );
    }
  }

  Future<void> showRevisions(Map<String, dynamic> card) async {
    try {
      final result = await m.memoryHistoryFor('${card['id']}');
      if (!mounted) return;
      await showDialog(
        context: context,
        builder: (_) => AlertDialog(
          title: const Text('修改记录'),
          content: SizedBox(
            width: 600,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  for (final v in (result['revisions'] as List? ?? []))
                    ListTile(
                      title: Text('${v['title'] ?? ''}'),
                      subtitle: Text(
                        '${v['at'] ?? ''} · ${v['action']}\n${v['content'] ?? ''}',
                      ),
                    ),
                ],
              ),
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('关闭'),
            ),
          ],
        ),
      );
    } catch (e) {
      m.error = '$e';
      m.update();
    }
  }

  bool _dreamSheetOpen = false;
  Future<void> showDreams(BuildContext context) async {
    if (_dreamSheetOpen || !mounted) return;
    _dreamSheetOpen = true;
    try {
      final sheet = showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        builder: (_) => DreamRecordsSheet(model: m),
      );
      unawaited(m.refreshDreams());
      await sheet;
    } finally {
      _dreamSheetOpen = false;
    }
  }
}

class DreamRecordsSheet extends StatelessWidget {
  const DreamRecordsSheet({super.key, required this.model});
  final AppController model;
  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: model,
    builder: (context, _) => DraggableScrollableSheet(
      expand: false,
      initialChildSize: 0.7,
      maxChildSize: 0.95,
      builder: (_, scroll) => ListView.builder(
        controller: scroll,
        padding: const EdgeInsets.all(24),
        itemCount: model.dreams.length + 1,
        itemBuilder: (context, index) {
          if (index == 0) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  '梦境记录',
                  style: TextStyle(fontFamily: 'KaiTi', fontSize: 30),
                ),
                const SizedBox(height: 18),
                if (model.dreamsLoading)
                  const Padding(
                    padding: EdgeInsets.only(bottom: 12),
                    child: Text('正在刷新梦境记录……'),
                  ),
                if (model.dreamsError != null) Text(model.dreamsError!),
                TextButton.icon(
                  onPressed: model.dreamsLoading
                      ? null
                      : () => model.refreshDreams(),
                  icon: const Icon(Icons.refresh),
                  label: Text(model.dreamsError == null ? '刷新' : '重试'),
                ),
                if (model.dreams.isEmpty &&
                    !model.dreamsLoading &&
                    model.dreamsError == null)
                  const Text('还没有梦境记录'),
              ],
            );
          }
          return _DreamRecord(
            key: ValueKey(
              model.dreams[index - 1]['sessionId'] ??
                  model.dreams[index - 1]['startedAt'] ??
                  index,
            ),
            dream: model.dreams[index - 1],
          );
        },
      ),
    ),
  );
}

class _DreamRecord extends StatefulWidget {
  const _DreamRecord({super.key, required this.dream});
  final Map<String, dynamic> dream;
  @override
  State<_DreamRecord> createState() => _DreamRecordState();
}

class _DreamRecordState extends State<_DreamRecord> {
  bool expanded = false;
  @override
  Widget build(BuildContext context) {
    final dream = widget.dream;
    return Card(
      child: ExpansionTile(
        title: Text('${dream['startedAt'] ?? ''}'),
        subtitle: Text(
          '${dream['currentDetail'] ?? dream['dreamStatus']} · ${dream['memoryCount'] ?? 0} 条记忆',
        ),
        onExpansionChanged: (value) => setState(() => expanded = value),
        children: expanded
            ? [
                for (final e in (dream['events'] as List? ?? []))
                  ListTile(
                    dense: true,
                    title: Text('${e['detail'] ?? ''}'),
                    subtitle: Text('${e['createdAt'] ?? ''}'),
                  ),
                if (dream['dreamError'] != null)
                  ListTile(
                    title: Text(
                      '${dream['dreamError']}',
                      style: const TextStyle(color: rose),
                    ),
                  ),
              ]
            : const [],
      ),
    );
  }
}

class ServerCredentialCard extends StatefulWidget {
  const ServerCredentialCard({super.key, required this.model});
  final AppController model;
  @override
  State<ServerCredentialCard> createState() => _ServerCredentialCardState();
}

class _ServerCredentialCardState extends State<ServerCredentialCard> {
  bool reveal = false;
  @override
  Widget build(BuildContext context) {
    final model = widget.model;
    final linked = model.lanHost['phoneConnected'] == true;
    final stale = model.serverStatusStale;
    final call = '${model.lanHost['callState'] ?? 'idle'}';
    final label = switch (call) {
      'active' => '手机通话中',
      'connecting' => '手机正在接通',
      'reconnecting' => '手机正在重连',
      _ => linked ? '手机未在通话' : '等待手机连接',
    };
    final devices = (model.lanHost['devices'] as List? ?? [])
        .whereType<Map>()
        .toList();
    final entries = (model.lanHost['credentials'] as List? ?? [])
        .whereType<Map>()
        .toList();
    final credential =
        entries.where((e) => e['kind'] == 'automatic').firstOrNull ??
        entries.firstOrNull;
    final route = const {
      'bluetooth': '蓝牙',
      'lan': '局域网',
      'public': 'EasyTier 公网',
    }[model.lanHost['phoneTransport']];
    Future<void> copy() async {
      await Clipboard.setData(
        ClipboardData(text: '${credential?['credential']}'),
      );
      if (context.mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(const SnackBar(content: Text('已复制，在手机上完成首次配对')));
      }
    }

    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(
                  stale
                      ? Icons.sync_problem
                      : linked
                      ? Icons.phonelink_ring
                      : Icons.phonelink,
                  color: stale ? rose : jade,
                ),
                const SizedBox(width: 12),
                Text(
                  stale
                      ? '状态暂未更新'
                      : linked
                      ? '手机已连接'
                      : '等待手机连接',
                  style: TextStyle(color: stale ? rose : jade),
                ),
                const Spacer(),
                if (!stale && route != null)
                  Text(
                    route,
                    style: const TextStyle(color: jade, fontSize: 12),
                  ),
              ],
            ),
            const SizedBox(height: 20),
            Text(
              stale
                  ? '正在核对手机状态'
                  : linked
                  ? label
                  : '把助手带到枕边',
              style: const TextStyle(fontFamily: 'KaiTi', fontSize: 32),
            ),
            const SizedBox(height: 12),
            Text(
              devices.isEmpty
                  ? '首次在手机粘贴配对凭证。以后直接选择已配对的手机。'
                  : '选择手机即可接入；切换设备时会结束上一台设备的通话。',
              style: const TextStyle(color: jade, height: 1.7),
            ),
            const SizedBox(height: 22),
            for (final device in devices)
              Padding(
                padding: const EdgeInsets.only(bottom: 10),
                child: Row(
                  children: [
                    Expanded(
                      child: FilledButton.tonalIcon(
                        onPressed: model.modeChanging
                            ? null
                            : () => model.selectPhone('${device['id']}'),
                        icon: Icon(
                          device['selected'] == true && linked
                              ? Icons.check_circle_outline
                              : Icons.phone_android,
                        ),
                        label: Text(_deviceName('${device['name']}')),
                      ),
                    ),
                    const SizedBox(width: 16),
                    Text(
                      stale
                          ? '待核对'
                          : device['reachable'] != true
                          ? '未连接'
                          : device['selected'] == true
                          ? '已连接'
                          : '待连接',
                      style: const TextStyle(color: jade, fontSize: 12),
                    ),
                  ],
                ),
              ),
            if (devices.isNotEmpty && !linked)
              const Padding(
                padding: EdgeInsets.only(bottom: 14),
                child: Text(
                  '手机休眠后，请先在手机打开语音陪伴助手，恢复待连接。',
                  style: TextStyle(color: jade, fontSize: 12),
                ),
              ),
            if (devices.isEmpty && credential != null)
              Align(
                alignment: Alignment.centerLeft,
                child: FilledButton.icon(
                  onPressed: model.modeChanging ? null : copy,
                  icon: const Icon(Icons.link),
                  label: const Text('复制首次配对凭证'),
                ),
              ),
            if (!stale && !linked && call != 'idle')
              Text(label, style: const TextStyle(color: jade)),
            const SizedBox(height: 18),
            const Divider(height: 1),
            ExpansionTile(
              tilePadding: EdgeInsets.zero,
              title: const Text(
                '连接与诊断详情',
                style: TextStyle(fontSize: 13, color: jade),
              ),
              childrenPadding: const EdgeInsets.only(bottom: 12),
              expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  '连接顺序：蓝牙 → 局域网 → EasyTier 公网',
                  style: const TextStyle(
                    color: jade,
                    fontSize: 12,
                    height: 1.8,
                  ),
                ),
                Text(
                  '蓝牙入口：${(model.lanHost['bluetooth'] as Map?)?['ready'] == true ? '已就绪' : '未就绪，仍可使用网络连接'}',
                  style: const TextStyle(
                    color: jade,
                    fontSize: 12,
                    height: 1.8,
                  ),
                ),
                if ((model.lanHost['remote'] as Map?)?['error']
                    case final String message)
                  Text(
                    message,
                    style: const TextStyle(color: rose, fontSize: 12),
                  ),
                if (credential != null) ...[
                  TextButton.icon(
                    onPressed: model.modeChanging ? null : copy,
                    icon: const Icon(Icons.copy, size: 16),
                    label: const Text('复制手机连接凭证'),
                  ),
                  TextButton(
                    onPressed: () => setState(() => reveal = !reveal),
                    child: Text(reveal ? '收起凭证' : '显示完整凭证'),
                  ),
                  if (reveal)
                    SelectableText(
                      '${credential['credential']}',
                      style: const TextStyle(fontSize: 12),
                    ),
                ],
                const Text(
                  '电脑静音不影响手机声音。自动空闲挂断会停止手机待连接服务，配对仍然保留。',
                  style: TextStyle(color: jade, fontSize: 12, height: 1.8),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  String _deviceName(String name) =>
      RegExp(r'(?:Xiaomi|小米)\s*15', caseSensitive: false).hasMatch(name)
      ? '小米 15'
      : name;
}

class ConnectionForm extends StatefulWidget {
  const ConnectionForm({super.key, required this.model, this.onConnected});
  final AppController model;
  final VoidCallback? onConnected;
  @override
  State<ConnectionForm> createState() => _ConnectionFormState();
}

class _ConnectionFormState extends State<ConnectionForm> {
  late final address = TextEditingController(text: widget.model.origin);
  final token = TextEditingController();
  late String _lastOrigin;
  bool _addressEdited = false;
  bool busy = false;
  @override
  void initState() {
    super.initState();
    _lastOrigin = widget.model.origin;
    widget.model.addListener(_restoreAddress);
  }

  void _restoreAddress() {
    final next = widget.model.origin;
    if (next == _lastOrigin) return;
    // Follow asynchronous restoration only while the field is untouched.
    // Never restore a token into the form or replace a user's address draft.
    if (!_addressEdited && address.text == _lastOrigin) address.text = next;
    _lastOrigin = next;
  }

  @override
  void didUpdateWidget(covariant ConnectionForm oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.model, widget.model)) {
      oldWidget.model.removeListener(_restoreAddress);
      widget.model.addListener(_restoreAddress);
      _restoreAddress();
    }
  }

  @override
  void dispose() {
    widget.model.removeListener(_restoreAddress);
    address.dispose();
    token.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      TextField(
        controller: address,
        onChanged: (_) => _addressEdited = true,
        decoration: const InputDecoration(
          labelText: '服务地址',
          hintText: 'https://你的域名',
          prefixIcon: Icon(Icons.link),
        ),
        autocorrect: false,
      ),
      const SizedBox(height: 16),
      TextField(
        controller: token,
        obscureText: true,
        autocorrect: false,
        enableSuggestions: false,
        decoration: const InputDecoration(
          labelText: '配对令牌',
          prefixIcon: Icon(Icons.key_outlined),
        ),
      ),
      const SizedBox(height: 22),
      if (Platform.isAndroid && widget.model.phoneConnection['running'] == true)
        TextButton.icon(
          onPressed: busy
              ? null
              : () async {
                  await widget.model.stopPhoneConnection();
                  if (mounted) setState(() {});
                },
          icon: const Icon(Icons.link_off),
          label: const Text('先断开当前连接（保留配对）'),
        ),
      FilledButton(
        onPressed: busy
            ? null
            : () async {
                setState(() => busy = true);
                final ok = await widget.model.connect(address.text, token.text);
                if (!mounted) return;
                setState(() => busy = false);
                if (ok) widget.onConnected?.call();
              },
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Text(busy ? '正在连接……' : '连接助手'),
        ),
      ),
    ],
  );
}
