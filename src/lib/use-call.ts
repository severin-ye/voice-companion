import { reportDiagnostic } from "./diagnostics.js";
import { diagnosticError } from "../../shared/diagnostics.js";
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api, type Health, type Message } from "./api.js";
import { VoiceSession, type VoiceSessionOptions } from "./voice-session.js";
import { AndroidVoiceSession, getAndroidCallSnapshot, isAndroidApp } from "./android-voice.js";
import { applyVoiceMessageToHistory } from "./voice-transcript-state.js";
import { SilenceDeadline } from "../../shared/silence.js";
import type { VoiceMessage } from "./voice-message.js";
import type { VoiceCueSettings } from "./voice-cue.js";
import type { ConversationStage } from "./chat-stream.js";

type CallController = {
  start(): Promise<void>;
  stop(reason?: "manual" | "silence"): void;
  detach?(): void;
  ownsSessionEnd?: boolean;
  updateSettings?(settings: Partial<VoiceSessionOptions> & { autoEnd: boolean }): void;
};

export function useCall({ health, serviceStatus, provider, sleepMode, contextRounds, voiceCueSettings, autoEnd, setMessages, setError, setConversationStage, refreshDreams }: {
  health?: Health; serviceStatus: string; provider: "auto" | "mimo" | "doubao" | "deepseek";
  sleepMode: boolean; contextRounds: number; voiceCueSettings: VoiceCueSettings; autoEnd: boolean;
  setMessages: Dispatch<SetStateAction<Message[]>>; setError: (error: string) => void;
  setConversationStage: (stage: ConversationStage | undefined) => void; refreshDreams: () => Promise<void>;
}) {
  const nativeSnapshot = useRef(getAndroidCallSnapshot());
  const [callState, setCallState] = useState<"idle" | "connecting" | "connected">(nativeSnapshot.current?.state || "idle");
  const [level, setLevel] = useState(0.08);
  const [elapsed, setElapsed] = useState(0);
  const [voiceMetrics, setVoiceMetrics] = useState<Extract<VoiceMessage, { kind: "metrics" }>>();
  const sessionId = useRef(nativeSnapshot.current?.sessionId || crypto.randomUUID());
  const voice = useRef<CallController | undefined>(undefined);
  const silence = useRef(new SilenceDeadline());
  const startedAt = useRef<number | undefined>(nativeSnapshot.current?.startedAt);
  useEffect(() => () => {
    const instance = voice.current;
    voice.current = undefined;
    if (instance?.detach) instance.detach(); else instance?.stop();
  }, []);
  const endCall = useCallback((reason: "manual" | "silence" = "manual") => {
    const endedSessionId = sessionId.current;
    const nativeOwnsEnd = voice.current?.ownsSessionEnd;
    voice.current?.stop(reason);
    voice.current = undefined;
    setCallState("idle");
    setLevel(0.08);
    setElapsed(0);
    startedAt.current = undefined;
    sessionId.current = crypto.randomUUID();
    if (nativeOwnsEnd) { void refreshDreams().catch(() => {}); return; }
    void api.endSession(endedSessionId, reason)
      .then(() => refreshDreams())
      .catch((cause) => {
        setError(cause instanceof Error ? cause.message : "本次通话尚未完成入梦标记");
      });
  }, [refreshDreams]);

  useEffect(() => {
    if (callState === "idle") return;
    const interval = window.setInterval(() => {
      if (startedAt.current) setElapsed((Date.now() - startedAt.current) / 1000);
      if (autoEnd && !voice.current?.ownsSessionEnd && silence.current.hasExpired()) endCall("silence");
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [autoEnd, callState, endCall]);

  const addTranscript = useCallback((message: VoiceMessage, messageSessionId: string) => {
    if (message.kind === "status") {
      setConversationStage(message.stage);
      return;
    }
    if (message.kind === "metrics") {
      setVoiceMetrics(message);
      return;
    }
    if (message.kind === "error") {
      setError(message.message);
      if (message.responseId) {
        setMessages((current) => applyVoiceMessageToHistory(current, message, {
          sessionId: messageSessionId,
          now: () => new Date().toISOString(),
          createId: () => crypto.randomUUID(),
        }));
      }
      return;
    }
    if (message.kind === "transcript" && message.role === "user" && message.final) {
      silence.current.recordActivity();
    }
    if (message.kind !== "transcript" && message.kind !== "interrupted") return;
    setMessages((current) => applyVoiceMessageToHistory(current, message, {
      sessionId: messageSessionId,
      now: () => new Date().toISOString(),
      createId: () => crypto.randomUUID(),
    }));
  }, []);

  // Recreate page subscriptions after an Activity/WebView rebuild, while the
  // foreground service keeps its original microphone, socket and session.
  useEffect(() => {
    const snapshot = nativeSnapshot.current;
    if (!snapshot || voice.current) return;
    const instance = new AndroidVoiceSession({
      ...snapshot.config, sessionId: snapshot.sessionId, provider: "deepseek",
      sleepMode: snapshot.config.sleepMode ?? sleepMode, contextRounds: snapshot.config.contextRounds || contextRounds,
      onSession: (id, at) => { sessionId.current=id; startedAt.current=at; },
      onMessage: message => { if (voice.current === instance) addTranscript(message, sessionId.current); },
      onLevel: next => { if (voice.current === instance) setLevel(next); },
      onState: state => {
        if (voice.current !== instance) return;
        if (state === "closed") { voice.current = undefined; startedAt.current = undefined; sessionId.current = crypto.randomUUID(); setLevel(0.08); }
        setCallState(state === "closed" ? "idle" : state);
      },
    });
    voice.current = instance;
    void instance.attach().catch(cause => {
      if (voice.current !== instance) return;
      instance.detach(); voice.current = undefined; startedAt.current = undefined;
      setCallState("idle"); setError(cause instanceof Error ? cause.message : "无法恢复安卓通话界面");
    });
  }, [addTranscript]);

  useEffect(() => {
    voice.current?.updateSettings?.({ sleepMode, contextRounds, voiceCueSettings, autoEnd });
  }, [sleepMode, contextRounds, voiceCueSettings, autoEnd]);

  const startCall = async () => {
    if (voice.current || startedAt.current !== undefined) return;
    setError("");
    if (serviceStatus !== "online" || !health || health.runtime.mode !== "live" || !health.speech.configured) {
      setError(serviceStatus !== "online" || !health
        ? "尚未连接当前服务，请通过一键启动网页版重新打开并完成配对。"
        : health.runtime.mode !== "live"
          ? "对话模型尚未配置，暂时无法通话。"
          : "语音配置未完成，暂时无法通话。");
      return;
    }
    startedAt.current = Date.now();
    silence.current = new SilenceDeadline(600_000, Date.now());
    setCallState("connecting");

    const callSessionId = sessionId.current;
    let instance: CallController | undefined;
    try {
      const options: VoiceSessionOptions & { autoEnd: boolean; onSession: (id: string, at: number) => void } = {
        url: api.voiceUrl(health.speech.path),
        sessionId: sessionId.current,
        provider,
        sleepMode,
        contextRounds,
        voiceCueSettings,
        autoEnd,
        onSession: (id, at) => { sessionId.current=id; startedAt.current=at; },
        onMessage: (message) => { if (voice.current === instance) addTranscript(message, instance?.ownsSessionEnd ? sessionId.current : callSessionId); },
        onLevel: (next) => { if (voice.current === instance) setLevel(next); },
        onState: (state) => {
          if (voice.current !== instance) return;
          if (state === "closed") { voice.current = undefined; startedAt.current = undefined; if (instance?.ownsSessionEnd) sessionId.current = crypto.randomUUID(); setLevel(0.08); }
          setCallState(state === "closed" ? "idle" : state);
        },
      };
      instance = isAndroidApp() ? new AndroidVoiceSession(options) : new VoiceSession(options);
      voice.current = instance;
      await instance.start();
    } catch (cause) {
      reportDiagnostic("voice.error", { sessionId: callSessionId, stage: "startup", error: diagnosticError(cause) });
      if (voice.current !== instance) return;
      voice.current?.stop();
      voice.current = undefined;
      startedAt.current = undefined;
      setElapsed(0);
      setLevel(0.08);
      setCallState("idle");
      setError(cause instanceof Error ? cause.message : "语音连接失败");
    }
  };

  return { callState, level, elapsed, voiceMetrics, sessionId, silence, startCall, endCall };
}
