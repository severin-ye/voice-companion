import { parseVoiceMessage } from "./voice-message.js";
import type { VoiceSessionOptions } from "./voice-session.js";

type NativeBridge = { postMessage(value: string): void; onmessage?: ((event: { data: string }) => void) | null };
type NativeConfig = Pick<VoiceSessionOptions, "url" | "sessionId" | "provider" | "sleepMode" | "contextRounds" | "voiceCueSettings"> & { autoEnd?: boolean };
export type AndroidCallSnapshot = { state: "connecting" | "connected"; sessionId: string; startedAt: number; config: NativeConfig };
declare global {
  interface Window {
    __SUMOER_ANDROID__?: { version: number; snapshot?: unknown };
    SumoerAndroidBridge?: NativeBridge;
  }
}
export function isAndroidApp(): boolean {
  return typeof window !== "undefined" && window.__SUMOER_ANDROID__?.version === 1;
}
export function getAndroidCallSnapshot(): AndroidCallSnapshot | undefined {
  if (!isAndroidApp()) return;
  const value = window.__SUMOER_ANDROID__?.snapshot as Partial<AndroidCallSnapshot> | undefined;
  if (!value || !["connecting", "connected"].includes(value.state || "") ||
    typeof value.sessionId !== "string" || !value.sessionId || !Number.isFinite(value.startedAt) || (value.startedAt || 0) <= 0) return;
  try {
    const url = new URL(value.config?.url || "");
    if (url.protocol !== "wss:" || url.pathname !== "/api/voice" || url.username || url.password || url.search || url.hash) return;
  } catch { return; }
  return value as AndroidCallSnapshot;
}

/** Page control only. Recording, playback and deadlines live in the Android service. */
export class AndroidVoiceSession {
  readonly ownsSessionEnd = true;
  private bridge?: NativeBridge;
  private requestId?: string;
  private pending?: { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
  private detached = false;
  constructor(private readonly options: VoiceSessionOptions & { autoEnd?: boolean; onSession?: (id: string, startedAt: number) => void }) {}

  start(): Promise<void> { return this.connect("start"); }
  attach(): Promise<void> { return this.connect("attach"); }
  private connect(command: "start" | "attach"): Promise<void> {
    if (!isAndroidApp() || !window.SumoerAndroidBridge) return Promise.reject(new Error("安卓原生通话接口不可用，请更新应用与系统 WebView"));
    if (this.pending) return Promise.reject(new Error("通话正在连接"));
    this.detached = false;
    this.bridge = window.SumoerAndroidBridge;
    this.bridge.onmessage = this.onEvent;
    this.requestId = crypto.randomUUID();
    this.options.onState("connecting");
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending; this.pending = undefined;
        if (command === "start") this.post({ command: "stop", reason: "manual" });
        this.detach(); pending?.reject(new Error("安卓通话启动超时，请确认录音和通知权限后重试"));
      }, 45_000);
      this.pending = { resolve, reject, timer };
      try {
        const { url, sessionId, sleepMode, contextRounds, voiceCueSettings, autoEnd } = this.options;
        this.post({ command, config: { url, sessionId, provider: "deepseek", sleepMode, contextRounds, voiceCueSettings, autoEnd } });
      } catch (error) { this.settle(error instanceof Error ? error : new Error("安卓通话接口失败")); this.detach(); }
    });
  }
  private post(value: Record<string, unknown>): void {
    this.bridge?.postMessage(JSON.stringify({ requestId: this.requestId, ...value }));
  }
  private settle(error?: Error): void {
    const pending = this.pending; this.pending = undefined;
    if (!pending) return;
    clearTimeout(pending.timer);
    if (error) pending.reject(error); else pending.resolve();
  }
  private readonly onEvent = ({ data }: { data: string }): void => {
    if (this.detached) return;
    let value: Record<string, unknown>;
    try { value = JSON.parse(data); if (!value || typeof value !== "object") return; } catch { return; }
    if (value.requestId && value.requestId !== this.requestId) return;
    // Only a reply to our own command can rebind a stale page to the service's
    // current call. Unsolicited events from other calls remain rejected.
    if (value.event === "state" && value.requestId === this.requestId && typeof value.sessionId === "string" && value.sessionId) {
      this.options.sessionId = value.sessionId;
      this.options.onSession?.(value.sessionId, typeof value.startedAt === "number" ? value.startedAt : Date.now());
    }
    if (value.sessionId && value.sessionId !== this.options.sessionId) return;
    if (value.event === "state" && ["connecting", "connected", "closed"].includes(String(value.state))) {
      const state = value.state as "connecting" | "connected" | "closed";
      if (window.__SUMOER_ANDROID__) window.__SUMOER_ANDROID__.snapshot = state === "closed" ? undefined : {
        state, sessionId: this.options.sessionId, startedAt: value.startedAt || Date.now(), config: value.config || this.options,
      };
      if (state === "connected") this.settle();
      if (state === "closed") this.settle(new Error("安卓通话已结束"));
      this.options.onState(state);
    } else if (value.event === "message" && value.message && typeof value.message === "object") {
      const message = parseVoiceMessage(JSON.stringify(value.message));
      // Native playback alone owns audio and its playback acknowledgements.
      if (message.kind !== "audio" && message.kind !== "unknown") this.options.onMessage(message);
    } else if (value.event === "level" && typeof value.level === "number" && Number.isFinite(value.level)) {
      this.options.onLevel(Math.max(0, Math.min(1, value.level)));
    } else if (value.event === "error") {
      const message = typeof value.message === "string" ? value.message : "安卓通话失败";
      this.options.onMessage({ kind: "error", message });
      this.settle(new Error(message));
    }
  };
  updateSettings(settings: Partial<NativeConfig>): void { this.post({ command: "settings", config: settings }); }
  stop(reason: "manual" | "silence" = "manual"): void {
    this.post({ command: "stop", reason }); this.settle(new Error("通话已取消")); this.detach(); this.options.onState("closed");
  }
  detach(): void {
    this.detached = true;
    this.settle(new Error("页面已离开通话界面"));
    if (this.bridge?.onmessage === this.onEvent) this.bridge.onmessage = null;
  }
}
