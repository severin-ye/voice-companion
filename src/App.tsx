import { version as appVersion } from "../package.json";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  BookHeart,
  Clock3,
  Download,
  History,
  MoonStar,
  Phone,
  PhoneOff,
  Send,
  Settings2,
  Sparkles,
  Trash2,
  WifiOff,
} from "lucide-react";
import { api, type DreamActivity, type MemoryKind, type MemoryReconciliationLog, type MemoryRevision, type Message, type PersonaCardDocument } from "./lib/api.js";
import { useCall } from "./lib/use-call.js";
import { PersonaCards } from "./components/PersonaCards.js";
import { CuePreview } from "./components/CuePreview.js";
import {
  CONTEXT_ROUNDS_STORAGE_KEY,
  DEFAULT_CONTEXT_ROUNDS,
  MAX_CONTEXT_ROUNDS,
  MIN_CONTEXT_ROUNDS,
  normalizeContextRounds,
} from "./lib/context-rounds.js";
import { useServiceData } from "./lib/use-service-data.js";
import { shouldFollowConversation } from "./lib/voice-session.js";
import { applyVoiceMessageToHistory } from "./lib/voice-transcript-state.js";
import type { AssistantSegment } from "../shared/assistant-content.js";
import { conversationStageLabel, type ConversationStage } from "./lib/chat-stream.js";
import { activeDream, dreamStatusLabel,dreamMemoryResultLabel } from "./lib/dream-status.js";
import {
  loadVoiceCueSettings,
  saveVoiceCueSettings,
  type VoiceCueSettings,
} from "./lib/voice-cue.js";

type Page = "call" | "memory" | "history" | "settings";

function RenderMessageContent({ content, segments }: { content: string; segments?: AssistantSegment[] }) {
  if (!segments?.length) return <>{content}</>;
  return <>{segments.map((segment, index) => segment.kind === "speech"
    ? <span key={index}>{segment.text}</span>
    : <span key={index} className={`assistant-${segment.kind}`}>（{segment.text}）</span>)}</>;
}

function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60).toString().padStart(2, "0");
  const rest = Math.floor(seconds % 60).toString().padStart(2, "0");
  return `${minutes}:${rest}`;
}

const memoryDecisionLabel = {
  add: "新增",
  skip_duplicate: "跳过重复",
  merge: "合并",
  supersede: "归档旧状态",
  keep_both: "保留两条",
} as const;

function MemoryLogEntry({ log }: { log: MemoryReconciliationLog }) {
  return <details className={`memory-log-entry ${log.status}`}>
    <summary><span>{memoryDecisionLabel[log.decision]}</span><strong>{log.candidateTitle}</strong><time>{new Date(log.createdAt).toLocaleString("zh-CN")}</time></summary>
    <p>{log.reason}</p>
    <dl><dt>候选分类</dt><dd>{log.candidateKind === "fact" ? "事实" : log.candidateKind === "preference" ? "偏好" : log.candidateKind === "interaction" ? "交互记忆" : "记忆规则"}</dd><dt>候选内容</dt><dd>{log.candidateContent}</dd><dt>使用模型</dt><dd>{log.provider || "规则直接判定"}</dd><dt>执行状态</dt><dd>{log.status === "applied" ? "已执行" : log.status === "fallback" ? "已安全降级" : "执行失败，原数据未删除"}</dd></dl>
    {log.matchedMemories.length ? <details className="memory-log-matches"><summary>查看参与比较的已有记忆（{log.matchedMemories.length}）</summary>{log.matchedMemories.map((item, index) => <article key={item.id || index}><strong>{item.title || item.id}</strong><p>{item.content}</p></article>)}</details> : null}
    {log.before !== undefined || log.after !== undefined ? <details className="memory-log-change"><summary>查看改动前后原始记录</summary><pre>{JSON.stringify({ before: log.before, after: log.after }, null, 2)}</pre></details> : null}
  </details>;
}

export function App() {
  const [page, setPage] = useState<Page>("call");
  const [error, setError] = useState("");
  const { health, serviceStatus, messages, setMessages, memories, setMemories,
    historyTotal, historyHasMore, historyLoading, loadOlderHistory, refreshHealth, refreshMemories } = useServiceData(setError);
  const [input, setInput] = useState("");
  const [sleepMode, setSleepMode] = useState(true);
  const [autoEnd, setAutoEnd] = useState(true);
  const provider = "deepseek" as const;
  const [contextRoundsInput, setContextRoundsInput] = useState(() =>
    localStorage.getItem(CONTEXT_ROUNDS_STORAGE_KEY) || String(DEFAULT_CONTEXT_ROUNDS));
  const contextRounds = normalizeContextRounds(contextRoundsInput);
  const [voiceCueSettings, setVoiceCueSettings] = useState(() =>
    loadVoiceCueSettings(typeof window === "undefined" ? undefined : window.localStorage));
  const [sending, setSending] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<any>();
  const [personaOpen, setPersonaOpen] = useState(false);
  const [personaDocument, setPersonaDocument] = useState<PersonaCardDocument>();
  const [personaSaving, setPersonaSaving] = useState(false);
  const [editingMemory, setEditingMemory] = useState<{ id: string; title: string; content: string; kind: MemoryKind }>();
  const [memoryImportOpen, setMemoryImportOpen] = useState(false);
  const [memoryImportText, setMemoryImportText] = useState("");
  const [memoryImporting, setMemoryImporting] = useState(false);
  const [memoryRevisions, setMemoryRevisions] = useState<Record<string, { loading: boolean; items: MemoryRevision[] }>>({});
  const [memoryLogsOpen, setMemoryLogsOpen] = useState(false);
  const [memoryLogsLoading, setMemoryLogsLoading] = useState(false);
  const [memoryLogs, setMemoryLogs] = useState<MemoryReconciliationLog[]>([]);
  const [conversationStage, setConversationStage] = useState<ConversationStage>();
  const [dreams, setDreams] = useState<DreamActivity[]>([]);
  const [dreamPanelOpen, setDreamPanelOpen] = useState(false);
  const [expandedDreamId, setExpandedDreamId] = useState<string>();
  const [dreamMemoryChanges, setDreamMemoryChanges] = useState<Record<string, { loading: boolean; loaded: boolean; logs: MemoryReconciliationLog[] }>>({});
  const dreamPillRef = useRef<HTMLButtonElement | null>(null);
  const dreamPanelRef = useRef<HTMLElement | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const followMessages = useRef(true);
  const historyEndRef = useRef<HTMLDivElement | null>(null);
  const followHistory = useRef(true);
  const previousPage = useRef<Page>("call");

  const refreshDreams = useCallback(async () => {
    if (serviceStatus !== "online") return;
    try {
      setDreams((await api.dreams()).dreams);
    } catch {
      // Dream status must never interrupt an active conversation.
    }
  }, [serviceStatus]);

  const { callState, level, elapsed, voiceMetrics, sessionId, silence, startCall, endCall } = useCall({
    health, serviceStatus, provider, sleepMode, contextRounds, voiceCueSettings, autoEnd,
    setMessages, setError, setConversationStage, refreshDreams,
  });
  const textRequest = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => textRequest.current?.abort(), []);

  const loadMemoryHistory = useCallback(async (id: string) => {
    if (memoryRevisions[id]) return;
    setMemoryRevisions((current) => ({ ...current, [id]: { loading: true, items: [] } }));
    try {
      const result = await api.memoryHistory(id);
      setMemoryRevisions((current) => ({ ...current, [id]: { loading: false, items: result.revisions } }));
    } catch (cause) {
      setMemoryRevisions((current) => ({ ...current, [id]: { loading: false, items: [] } }));
      setError(cause instanceof Error ? cause.message : "无法读取记忆修改历史");
    }
  }, [memoryRevisions]);

  useEffect(() => {
    const handler = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event);
    };
    window.addEventListener("beforeinstallprompt", handler);
    return () => window.removeEventListener("beforeinstallprompt", handler);
  }, []);

  useEffect(() => {
    if (page === "memory" && serviceStatus === "online") void refreshMemories();
  }, [page, refreshMemories, serviceStatus]);

  useEffect(() => {
    if (serviceStatus !== "online") return;
    void refreshDreams();
    const interval = window.setInterval(() => void refreshDreams(), 2_000);
    return () => window.clearInterval(interval);
  }, [refreshDreams, serviceStatus]);

  useEffect(() => {
    if (!dreamPanelOpen) return;
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!dreamPanelRef.current?.contains(target) && !dreamPillRef.current?.contains(target)) setDreamPanelOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [dreamPanelOpen]);

  const loadDreamMemoryChanges = async (sessionId: string) => {
    const current = dreamMemoryChanges[sessionId];
    if (current?.loading || current?.loaded) return;
    setDreamMemoryChanges((items) => ({ ...items, [sessionId]: { loading: true, loaded: false, logs: [] } }));
    try {
      const result = await api.memoryReconciliationLogs({ sessionId, limit: 200 });
      setDreamMemoryChanges((items) => ({ ...items, [sessionId]: { loading: false, loaded: true, logs: result.logs } }));
    } catch (cause) {
      setDreamMemoryChanges((items) => ({ ...items, [sessionId]: { loading: false, loaded: false, logs: [] } }));
      setError(cause instanceof Error ? cause.message : "无法读取本次记忆改动");
    }
  };

  useLayoutEffect(() => {
    if (page !== "call" || !followMessages.current || !messagesRef.current) return;
    messagesRef.current.scrollTop = messagesRef.current.scrollHeight;
  }, [messages, page]);

  useEffect(() => {
    if (page !== "history") return;
    const updateFollowHistory = () => {
      followHistory.current = shouldFollowConversation(document.documentElement, 80);
    };
    window.addEventListener("scroll", updateFollowHistory, { passive: true });
    return () => window.removeEventListener("scroll", updateFollowHistory);
  }, [page]);

  useLayoutEffect(() => {
    const enteredHistory = page === "history" && previousPage.current !== "history";
    previousPage.current = page;
    if (enteredHistory) followHistory.current = true;
    if (page !== "history" || !followHistory.current) return;
    historyEndRef.current?.scrollIntoView({ block: "end" });
  }, [messages, page]);

  const updateVoiceCueSettings = (patch: Partial<VoiceCueSettings>) => {
    setVoiceCueSettings((current) => {
      const next = { ...current, ...patch };
      saveVoiceCueSettings(typeof window === "undefined" ? undefined : window.localStorage, next);
      return next;
    });
  };

  const sendText = async () => {
    const text = input.trim();
    if (!text || sending) return;
    if (serviceStatus !== "online") {
      setError("尚未连接当前服务，请通过一键启动网页版重新打开并完成配对。");
      return;
    }
    const controller = new AbortController();
    textRequest.current = controller;
    setInput("");
    setSending(true);
    silence.current.recordActivity();
    const userMessage: Message = {
      id: crypto.randomUUID(),
      role: "user",
      content: text,
      sessionId: sessionId.current,
    };
    setMessages((current) => [...current, userMessage]);
    const requestStartedAt = Date.now();
    const requestSessionId = sessionId.current;
    let responseId = "";
    let reportedFirstRender = false;
    try {
      await api.chatStream({
        sessionId: requestSessionId,
        requestId: String(userMessage.id),
        text,
        provider,
        sleepMode,
        contextRounds,
      }, (event) => {
        if (event.type === "session") {
          responseId = event.responseId;
          return;
        }
        if (event.type === "status") {
          setConversationStage(event.stage);
          return;
        }
        if (event.type === "delta") {
          setMessages((current) => applyVoiceMessageToHistory(current, {
            kind: "transcript",
            role: "assistant",
            text: event.text,
            segments: event.segments,
            final: false,
            responseId: event.responseId || responseId,
          }, {
            sessionId: requestSessionId,
            now: () => new Date().toISOString(),
            createId: () => crypto.randomUUID(),
          }));
          if (!reportedFirstRender && (event.responseId || responseId)) {
            reportedFirstRender = true;
            const id = event.responseId || responseId;
            window.requestAnimationFrame(() => {
              void api.reportLatency(id, { firstTextRenderedMs: Date.now() - requestStartedAt }).catch(() => undefined);
            });
          }
          return;
        }
        if (event.type === "done") {
          const id = event.responseId || responseId;
          setMessages((current) => current.map((message) =>
            message.id === `voice:assistant:${id}`
              ? { ...message, content: event.text, segments: event.segments, sources: event.sources }
              : message));
          setConversationStage(undefined);
          return;
        }
        if (event.type === "error") {
          const id = event.responseId || responseId;
          if (id) setMessages((current) => current.filter((message) => message.id !== `voice:assistant:${id}`));
          throw new Error(event.message);
        }
      }, controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : "发送失败");
      setConversationStage(undefined);
    } finally {
      if (textRequest.current === controller) textRequest.current = undefined;
      setSending(false);
    }
  };

  const statusLabel = conversationStage
    ? conversationStageLabel(conversationStage)
    : callState === "idle"
      ? "今晚还没有通话"
      : callState === "connected"
        ? "助手正在听"
        : callState === "connecting"
          ? "正在接通"
          : "正在连接语音";
  const currentDream = activeDream(dreams);

  return (
    <div className="app-shell">
      <div className="ambient-grain" aria-hidden="true" />
      <header className="topbar">
        <button className="wordmark" onClick={() => setPage("call")}>
          <span className="seal">墨</span>
          <span><strong>语音陪伴助手</strong><small>语音陪伴</small></span>
        </button>
        <div className="topbar-status">
        <button ref={dreamPillRef} className={`dream-pill ${currentDream?.dreamStatus || "idle"}`} onClick={() => setDreamPanelOpen((value) => {
          if (!value) setExpandedDreamId(currentDream?.sessionId);
          return !value;
        })}>
          <MoonStar size={13} />
          {currentDream ? dreamStatusLabel(currentDream) : "梦境记录"}
        </button>
        <span className={`service-pill ${serviceStatus === "online" && health?.runtime.mode === "live" ? "live" : "demo"}`}>
          {serviceStatus === "online" && health?.runtime.mode === "live" ? <Sparkles size={13} /> : <WifiOff size={13} />}
          {serviceStatus === "connecting"
            ? "正在连接核心服务"
            : serviceStatus === "offline"
              ? "核心服务离线 · 显示本地快照"
              : health?.runtime.mode === "live"
                ? health.instance.mode === "desktop" ? "正式服务已校验" : health.instance.mode === "development" ? "开发服务" : health.instance.mode === "server" ? "服务器服务已校验" : "隔离测试服务"
                : "配置未完成"}
        </span>
        </div>
      </header>

      {dreamPanelOpen ? (
        <aside ref={dreamPanelRef} className="dream-panel" aria-label="做梦记录">
          <div className="dream-panel-heading">
            <div><strong>{currentDream ? dreamStatusLabel(currentDream) : "做梦记录"}</strong><p>{currentDream?.currentDetail || "这里记录每次通话结束后的真实记忆整理过程。"}</p></div>
            <button className="secondary-action" onClick={() => void refreshDreams()}>刷新</button>
          </div>
          <div className="dream-activity-list">
            {dreams.length ? dreams.map((dream) => {
              const open = expandedDreamId === dream.sessionId;
              const changes = dreamMemoryChanges[dream.sessionId];
              return <article className={`dream-activity ${dream.dreamStatus}`} key={dream.sessionId}>
                <button className="dream-activity-summary" aria-expanded={open} onClick={() => setExpandedDreamId(open ? undefined : dream.sessionId)}>
                  <span>{dreamStatusLabel(dream)}</span>
                  <time>{new Date(dream.endedAt || dream.startedAt).toLocaleString("zh-CN")}</time>
                </button>
                {open ? <div className="dream-activity-body" onClick={(event) => {
                  if (!(event.target as HTMLElement).closest("button, details")) setExpandedDreamId(undefined);
                }}>
                  <p>{dream.memoryReceipt||dream.dreamStatus==="completed"?dreamMemoryResultLabel(dream):dream.currentDetail||"尚无详细记录"}</p>
                  <ol>{dream.events.map((event) => <li key={event.id}><time>{new Date(event.createdAt).toLocaleString("zh-CN")}</time><span>{event.detail}</span></li>)}</ol>
                  <button className="dream-memory-action" onClick={(event) => { event.stopPropagation(); void loadDreamMemoryChanges(dream.sessionId); }}>查看本次记忆改动{dream.memoryCount ? `（${dream.memoryCount}）` : ""}</button>
                  {changes?.loading ? <p className="dream-memory-empty">正在读取……</p> : changes?.loaded ? changes.logs.length
                    ? <div className="dream-memory-changes">{changes.logs.map((log) => <MemoryLogEntry key={log.id} log={log} />)}</div>
                    : <p className="dream-memory-empty">{dream.memoryReceipt?dreamMemoryResultLabel(dream):"这条旧梦发生时还没有记录逐条关联，无法可靠还原细分原因。"}</p>
                    : null}
                </div> : null}
              </article>;
            }) : <p className="dream-empty">还没有结束过可整理的通话。</p>}
          </div>
        </aside>
      ) : null}

      <main>
        {page === "call" && (
          <section className="call-layout">
            <div className="call-stage">
              <div className={`ink-orbit ${callState !== "idle" ? "awake" : ""}`} style={{ "--voice": level } as React.CSSProperties}>
                <div className="moon-disc"><span>墨</span></div>
              </div>
              <p className="eyebrow"><MoonStar size={14} /> 睡前陪伴</p>
              <h1>{statusLabel}</h1>
              <p className="call-time">{callState === "idle" ? "等待通话" : formatDuration(elapsed)}</p>
              <div className="call-actions">
                {callState === "idle" ? (
                  <button className="round-button call" onClick={startCall} aria-label="开始通话"><Phone /></button>
                ) : (
                  <button className="round-button hangup" onClick={() => endCall("manual")} aria-label="结束通话"><PhoneOff /></button>
                )}
                <button className={`round-button secondary ${sleepMode ? "active" : ""}`} onClick={() => setSleepMode((value) => !value)} aria-label="睡前模式">
                  <MoonStar />
                </button>
              </div>
              {serviceStatus !== "online" && <p className="mode-note">尚未连接当前服务，请通过一键启动网页版重新打开。下方历史仅供查看。</p>}
            </div>

            <aside className="conversation-card">
              <div className="section-heading"><span>此刻</span><small>{messages.length ? "最近的对话" : "尚未开口"}</small></div>
              <div
                className="messages"
                aria-live="polite"
                ref={messagesRef}
                onScroll={(event) => {
                  followMessages.current = shouldFollowConversation(event.currentTarget);
                }}
              >
                {messages.length === 0 ? (
                  <div className="empty-copy"><BookHeart /><p>用户开口以后，我会把真正重要的事记下来。</p></div>
                ) : messages.map((message) => (
                  <article className={`message ${message.role}`} key={message.id}>
                    <small>{message.role === "assistant" ? "助手" : "用户"}</small>
                    <p><RenderMessageContent content={message.content} segments={message.segments} /></p>
                    {message.sources?.length ? <div className="message-sources">{message.sources.map((source) => <a key={source.url} href={source.url} target="_blank" rel="noreferrer">{source.title}</a>)}</div> : null}
                  </article>
                ))}
              </div>
              <div className="composer">
                <input value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void sendText(); }} placeholder="也可以先打字告诉助手……" />
                <button onClick={() => void sendText()} disabled={!input.trim() || sending} aria-label="发送"><Send size={18} /></button>
              </div>
            </aside>
          </section>
        )}

        {page === "memory" && (
          <section className="content-page">
            <div className="memory-page-heading">
              <div className="page-title"><p>长久记得</p><h2>助手记住的事情</h2><span>导入记忆与对话记忆统一按最后修改时间排列；当前版本会在对话中提供给语音陪伴助手。</span></div>
              <div className="memory-heading-actions">
                <button className="secondary-action" onClick={async () => {
                  const next = !memoryLogsOpen;
                  setMemoryLogsOpen(next);
                  if (!next || memoryLogs.length) return;
                  setMemoryLogsLoading(true);
                  try { setMemoryLogs((await api.memoryReconciliationLogs()).logs); }
                  catch (cause) { setError(cause instanceof Error ? cause.message : "无法读取记忆整理日志"); }
                  finally { setMemoryLogsLoading(false); }
                }}>整理日志</button>
                <button className="primary-action" onClick={() => setMemoryImportOpen((current) => !current)}>导入记忆</button>
              </div>
            </div>
            {memoryLogsOpen ? (
              <section className="memory-log-panel">
                <div className="memory-log-heading"><div><strong>记忆整理 Agent 日志</strong><p>自动合并、跳过重复和新旧状态取舍都会记录在这里；日志只追加，不会随卡片修改或删除而消失。</p></div><button className="secondary-action" disabled={memoryLogsLoading} onClick={async () => { setMemoryLogsLoading(true); try { setMemoryLogs((await api.memoryReconciliationLogs()).logs); } finally { setMemoryLogsLoading(false); } }}>刷新</button></div>
                {memoryLogsLoading ? <p>读取中…</p> : memoryLogs.length ? <div className="memory-log-list">{memoryLogs.map((log) => <MemoryLogEntry key={log.id} log={log} />)}</div> : <p>还没有整理日志。下一次导入记忆或做梦写入后会自动记录。</p>}
              </section>
            ) : null}
            {memoryImportOpen ? (
              <section className="memory-import-panel">
                <strong>用自然语言添加记忆</strong>
                <p>写下要助手长期记住的内容。保存时会自动整理成一张或多张“标题 + Markdown 正文”卡片，不会凭空补充事实。</p>
                <textarea value={memoryImportText} onChange={(event) => setMemoryImportText(event.target.value)} placeholder="例如：以后一直叫我用户。我睡前更喜欢安静陪伴，不要主动找新话题。" />
                <div>
                  <button className="secondary-action" onClick={() => { setMemoryImportOpen(false); setMemoryImportText(""); }}>取消</button>
                  <button className="primary-action" disabled={memoryImportText.trim().length < 4 || memoryImporting} onClick={async () => {
                    setMemoryImporting(true);
                    try {
                      const result = await api.importMemories(memoryImportText);
                      setMemoryImportText("");
                      setMemoryImportOpen(false);
                      await refreshMemories();
                      if (!result.imported) setError("这些内容与已有记忆重复，没有再次导入");
                    } catch (cause) {
                      setError(cause instanceof Error ? cause.message : "记忆导入失败");
                    } finally {
                      setMemoryImporting(false);
                    }
                  }}>{memoryImporting ? "整理中…" : "整理并导入"}</button>
                </div>
              </section>
            ) : null}
            {serviceStatus === "offline" ? (
              <div className="notice-card"><WifiOff /><div><strong>核心服务未启动</strong><p>记忆仍保存在本机；服务恢复后会自动重新载入。</p></div></div>
            ) : !health?.memory.available ? (
              <div className="notice-card"><WifiOff /><div><strong>Mem0 尚未连通</strong><p>{health?.memory.lastError || "补齐火山方舟嵌入模型后即可导入。交接原件没有被修改。"}</p></div></div>
            ) : !health.memory.seed.imported ? (
              <button className="primary-action" onClick={async () => {
                try {
                  await api.importSeed();
                  await refreshHealth();
                  await refreshMemories();
                } catch (cause) {
                  setError(cause instanceof Error ? cause.message : "交接记忆导入失败");
                }
              }}>导入交接记忆</button>
            ) : null}
            <div className="memory-grid">
              {memories.map((memory) => (
                <article className="memory-card" key={memory.id}>
                  <div className="memory-card-meta">
                    <span>{memory.source === "handoff-seed" || memory.source === "imported" ? "导入记忆" : "对话记忆"}</span>
                    <span>{memory.kind === "preference" ? "偏好" : memory.kind === "interaction" ? "交互记忆" : memory.kind === "rule" ? "记忆规则" : "事实"}</span>
                    <time>创建：{memory.createdAt ? new Date(memory.createdAt).toLocaleString("zh-CN") : "旧数据未记录"}</time>
                    <time>最后修改：{memory.updatedAt ? new Date(memory.updatedAt).toLocaleString("zh-CN") : memory.createdAt ? new Date(memory.createdAt).toLocaleString("zh-CN") : "旧数据未记录"}</time>
                  </div>
                  {memory.issues?.length ? <small className="memory-issues">建议整理：{memory.issues.map((issue) => ({ duplicate: "重复", nonChinese: "非中文", transient: "瞬时信息" })[issue]).join("、")}</small> : null}
                  {memory.sourceSessionId ? <small className="memory-source">来源通话：{memory.sourceSessionId}</small> : null}
                  {memory.evidence?.length ? <blockquote className="memory-evidence">依据原话：{memory.evidence.join("；")}</blockquote> : null}
                  {editingMemory?.id === memory.id ? (
                    <div className="memory-editor">
                      <select value={editingMemory.kind} onChange={(event) => setEditingMemory({ ...editingMemory, kind: event.target.value as MemoryKind })} aria-label="记忆分类">
                        <option value="fact">事实</option>
                        <option value="preference">偏好</option>
                        <option value="interaction">交互记忆</option>
                        <option value="rule">记忆规则</option>
                      </select>
                      <input value={editingMemory.title} onChange={(event) => setEditingMemory({ ...editingMemory, title: event.target.value })} aria-label="编辑记忆标题" />
                      <textarea value={editingMemory.content} onChange={(event) => setEditingMemory({ ...editingMemory, content: event.target.value })} aria-label="编辑记忆内容" />
                      <div><button className="secondary-action" onClick={() => setEditingMemory(undefined)}>取消</button><button className="primary-action" disabled={!editingMemory.title.trim() || !editingMemory.content.trim()} onClick={async () => { await api.updateMemory(memory.id, { title: editingMemory.title, content: editingMemory.content, kind: editingMemory.kind }); setEditingMemory(undefined); setMemoryRevisions((current) => { const next = { ...current }; delete next[memory.id]; return next; }); await refreshMemories(); }}>保存</button></div>
                    </div>
                  ) : (
                    <div className="memory-card-body">
                      <h3>{memory.title || "长期记忆"}</h3>
                      <div className="memory-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]}>{memory.content || memory.memory}</ReactMarkdown></div>
                    </div>
                  )}
                  <details className="memory-revisions" onToggle={(event) => { if (event.currentTarget.open) void loadMemoryHistory(memory.id); }}>
                    <summary>历史修改版本</summary>
                    {memoryRevisions[memory.id]?.loading ? <p>读取中…</p> : memoryRevisions[memory.id]?.items.length ? (
                      <div className="memory-revision-list">{memoryRevisions[memory.id].items.map((revision) => (
                        <article key={revision.id}>
                          <time>{revision.at ? new Date(revision.at).toLocaleString("zh-CN") : "未记录时间"} · {revision.action === "create" ? "创建" : revision.action === "delete" ? "删除" : "修改"}</time>
                          <strong>{revision.title}</strong>
                          <div className="memory-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]}>{revision.content}</ReactMarkdown></div>
                        </article>
                      ))}</div>
                    ) : <p>暂无可显示的修改记录。</p>}
                  </details>
                  <div className="memory-actions">
                    <button aria-label="编辑记忆" onClick={() => setEditingMemory({ id: memory.id, title: memory.title || "长期记忆", content: memory.content || memory.memory, kind: memory.kind || "fact" })}>编辑</button>
                    <button aria-label="删除记忆" onClick={async () => { if (!window.confirm("确定删除这条长期记忆吗？")) return; await api.deleteMemory(memory.id); await refreshMemories(); }}><Trash2 size={16} /></button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        )}

        {page === "history" && (
          <section className="content-page">
            <div className="page-title"><p>原话留存</p><h2>完整对话</h2><span>已载入 {messages.length} / {historyTotal} 条；原始记录保存在本地 SQLite，不依赖 Mem0 的摘要。</span></div>
            {historyHasMore ? <button className="secondary-action" disabled={historyLoading} onClick={() => void loadOlderHistory()}>{historyLoading ? "载入中…" : "载入更早的对话"}</button> : null}
            <div className="history-list">
              {messages.map((message) => (
                <article key={message.id}><small>{message.role === "assistant" ? "助手" : "用户"}</small><p><RenderMessageContent content={message.content} segments={message.segments} /></p><time>{message.createdAt ? new Date(message.createdAt).toLocaleString("zh-CN") : "本次会话"}</time></article>
              ))}
            </div>
            <div className="history-end" ref={historyEndRef} aria-hidden="true" />
          </section>
        )}

        {page === "settings" && (
          <section className="content-page settings-page">
            <div className="page-title"><p>清楚明白</p><h2>设置与连接</h2><span>缺什么就明确显示什么，不用一句“连接失败”含糊过去。</span></div>
            <article className="setting-card"><div><strong>应用版本</strong><p>语音陪伴助手 {appVersion}</p></div></article>
            <div className="settings-grid">
              <article className="setting-card"><div><strong>推理模型</strong><p>聊天使用 DeepSeek 4.1 Flash，联网使用 DeepSeek 官方搜索与网页读取。语音识别和朗读继续使用豆包。</p></div><span>DeepSeek 4.1 Flash</span></article>
              <article className="setting-card"><div><strong>短期上下文轮数</strong><p>默认 50 轮，可输入 1–500；当前未挂断的整段通话始终完整保留。</p></div><input type="number" min={MIN_CONTEXT_ROUNDS} max={MAX_CONTEXT_ROUNDS} step={1} value={contextRoundsInput} onChange={(event) => setContextRoundsInput(event.target.value)} onBlur={() => {
                const normalized = String(normalizeContextRounds(contextRoundsInput));
                setContextRoundsInput(normalized);
                localStorage.setItem(CONTEXT_ROUNDS_STORAGE_KEY, normalized);
              }} aria-label="短期上下文轮数" /></article>
              <article className="setting-card"><div><strong>语音陪伴助手的人设</strong><p>这是长期维护的正式人设，保存后下一次对话立即生效。</p></div><button className="secondary-action" onClick={async () => {
                try {
                  const result = await api.personaCards();
                  setPersonaDocument(result);
                  setPersonaOpen(true);
                } catch (cause) {
                  setError(cause instanceof Error ? cause.message : "无法读取人设");
                }
              }}>编辑人设</button></article>
              <article className="setting-card"><div><strong>十分钟静默结束</strong><p>睡着后尽快结束，避免继续消耗额度。</p></div><button className={`switch ${autoEnd ? "on" : ""}`} onClick={() => setAutoEnd((value) => !value)} aria-label="切换自动结束"><span /></button></article>
              <article className="setting-card"><div><strong>实时语音提示音</strong><p>下次通话起生效；睡前模式会自动使用更轻的提示音 profile。</p></div><button className={`switch ${voiceCueSettings.enabled ? "on" : ""}`} onClick={() => updateVoiceCueSettings({ enabled: !voiceCueSettings.enabled })} aria-label="切换实时语音提示音"><span /></button></article>
              <CuePreview settings={voiceCueSettings} sleepMode={sleepMode} disabled={callState !== "idle"} />
              <article className="setting-card"><div><strong>Ready 提示音</strong><p>助手自然播完后提示可以开口；打断或取消时不播放。</p></div><button disabled={!voiceCueSettings.enabled} className={`switch ${voiceCueSettings.readyEnabled ? "on" : ""}`} onClick={() => updateVoiceCueSettings({ readyEnabled: !voiceCueSettings.readyEnabled })} aria-label="切换 Ready 提示音"><span /></button></article>
              <article className="setting-card"><div><strong>End 提示音</strong><p>你的话已提交识别时轻声确认；不会因普通短暂停顿触发。</p></div><button disabled={!voiceCueSettings.enabled} className={`switch ${voiceCueSettings.endEnabled ? "on" : ""}`} onClick={() => updateVoiceCueSettings({ endEnabled: !voiceCueSettings.endEnabled })} aria-label="切换 End 提示音"><span /></button></article>
              <article className="setting-card"><div><strong>提示音音量</strong><p>当前 {Math.round(voiceCueSettings.volume * 100)}%；End 素材本身仍显著轻于 Ready。</p></div><input className="cue-volume" type="range" min={0} max={100} step={5} disabled={!voiceCueSettings.enabled} value={Math.round(voiceCueSettings.volume * 100)} onChange={(event) => updateVoiceCueSettings({ volume: Number(event.target.value) / 100 })} aria-label="提示音音量" /></article>
              <article className="setting-card"><div><strong>搜索等待音</strong><p>仅实时语音联网搜索时播放；快速搜索与深度阅读使用不同节奏。</p></div><button disabled={!voiceCueSettings.enabled} className={`switch ${voiceCueSettings.searchEnabled ? "on" : ""}`} onClick={() => updateVoiceCueSettings({ searchEnabled: !voiceCueSettings.searchEnabled })} aria-label="切换搜索等待音"><span /></button></article>
              <article className="setting-card"><div><strong>搜索音量</strong><p>当前 {Math.round(voiceCueSettings.searchVolume * 100)}%；独立于 Ready / End，睡前模式会再降低 4dB。</p></div><input className="cue-volume" type="range" min={0} max={100} step={5} disabled={!voiceCueSettings.enabled || !voiceCueSettings.searchEnabled} value={Math.round(voiceCueSettings.searchVolume * 100)} onChange={(event) => updateVoiceCueSettings({ searchVolume: Number(event.target.value) / 100 })} aria-label="搜索音量" /></article>
              <article className="setting-card"><div><strong>当前服务实例</strong><p>{serviceStatus === "online" && health ? `${health.instance.mode === "desktop" ? "正式" : health.instance.mode === "development" ? "开发" : health.instance.mode === "server" ? "服务器" : "隔离测试"}实例 · ${health.instance.turnCount} 条原始对话` : "当前离线；页面正在显示最后一次成功快照"}</p></div><span className="state-text">{serviceStatus === "online" ? "已校验" : "离线"}</span></article>
              <article className="setting-card"><div><strong>Mem0</strong><p>{serviceStatus === "online" && health?.memory.available ? "只记录长期有效的信息，新记忆统一为中文" : serviceStatus === "offline" ? "离线时不把快照误报成空记忆" : "等待嵌入模型配置"}</p></div><span className="state-text">{serviceStatus === "offline" ? "离线" : health?.memory.available ? "可用" : "未配置"}</span></article>
              <article className="setting-card"><div><strong>豆包语音</strong><p>流式识别 → 对话 → 语音合成 2.0</p></div><span className="state-text">{serviceStatus === "offline" ? "离线" : health?.speech.configured ? "已配置" : "未配置"}</span></article>
              <article className="setting-card"><div><strong>最近一次语音延迟</strong><p>{voiceMetrics ? `识别 ${voiceMetrics.asrMs}ms · 模型首字 ${voiceMetrics.modelFirstTokenMs ?? "—"}ms · 首段语音 ${voiceMetrics.firstAudioMs}ms` : "完成一次真实语音对话后显示分段延迟"}</p></div><span className="state-text">{voiceMetrics?.endToFirstAudioMs ? `${voiceMetrics.endToFirstAudioMs}ms` : "待测"}</span></article>
            </div>
            {personaOpen && personaDocument ? (
              <section className="persona-editor" aria-label="编辑语音陪伴助手的人设">
                <div><strong>正式人设卡片</strong><p>一级章节一张卡片。点击编辑、拖动排序；保存后自动合成为完整人设，原始交接文件不会被改动。</p></div>
                <PersonaCards document={personaDocument} onChange={setPersonaDocument} />
                <div className="editor-actions">
                  <button className="secondary-action" onClick={() => setPersonaOpen(false)}>取消</button>
                  <button className="primary-action" disabled={personaSaving || !personaDocument.cards.length || personaDocument.cards.some((card) => !card.title.trim() || !card.body.trim())} onClick={async () => {
                    setPersonaSaving(true);
                    try {
                      const result = await api.updatePersonaCards(personaDocument);
                      setPersonaDocument(result);
                      setPersonaOpen(false);
                      setError("");
                    } catch (cause) {
                      setError(cause instanceof Error ? cause.message : "保存人设失败");
                    } finally {
                      setPersonaSaving(false);
                    }
                  }}>{personaSaving ? "保存中…" : "保存人设"}</button>
                </div>
              </section>
            ) : null}
            {serviceStatus === "online" && health?.runtime.missing?.length ? <div className="missing-list"><strong>仍缺少</strong>{health.runtime.missing.map((item) => <code key={item}>{item}</code>)}</div> : null}
            {installPrompt ? <button className="primary-action" onClick={async () => { await installPrompt.prompt(); setInstallPrompt(undefined); }}><Download size={18} /> 安装到此设备</button> : null}
          </section>
        )}
      </main>

      {error && <button className="error-banner" onClick={() => setError("")}>{error}</button>}

      <nav className="bottom-nav" aria-label="主导航">
        <button className={page === "call" ? "active" : ""} onClick={() => setPage("call")}><Phone /><span>通话</span></button>
        <button className={page === "memory" ? "active" : ""} onClick={() => setPage("memory")}><BookHeart /><span>记忆</span></button>
        <button className={page === "history" ? "active" : ""} onClick={() => setPage("history")}><History /><span>旧话</span></button>
        <button className={page === "settings" ? "active" : ""} onClick={() => setPage("settings")}><Settings2 /><span>设置</span></button>
      </nav>
    </div>
  );
}
