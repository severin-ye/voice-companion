import { createLocalVoiceDetector, type LocalVoiceDetector } from "./voice-gate.js";
import { VoiceCapture } from "./voice/capture.js";
import { VoicePlayback } from "./voice/playback.js";
import { VoiceInterruption } from "./voice/interruption.js";
export { PcmPreRoll } from "./voice/capture.js";
import { reportDiagnostic } from "./diagnostics.js";
import { diagnosticError } from "../../shared/diagnostics.js";
import { parseVoiceMessage, type VoiceMessage } from "./voice-message.js";
import {
  LocalVoiceCuePlayer,
  VoiceCueEventGuard,
  type VoiceCueKind,
  type VoiceCuePlayback,
  type VoiceCueSettings,
} from "./voice-cue.js";

export type VoiceSessionOptions = {
  url: string;
  sessionId: string;
  provider: "auto" | "mimo" | "doubao" | "deepseek";
  sleepMode: boolean;
  contextRounds: number;
  onMessage: (message: VoiceMessage) => void;
  onLevel: (level: number) => void;
  onState: (state: "connecting" | "connected" | "closed") => void;
  voiceDetectorFactory?: typeof createLocalVoiceDetector;
  voiceCueSettings?: VoiceCueSettings;
  voiceCues?: VoiceCuePlayback;
};

export function shouldFollowConversation(
  element: Pick<HTMLElement, "scrollTop" | "clientHeight" | "scrollHeight">,
  threshold = 32,
): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= threshold;
}

export class VoiceSession {
  private detector?: LocalVoiceDetector;
  private socket?: WebSocket;
  private context?: AudioContext;
  private stream?: MediaStream;
  private processor?: ScriptProcessorNode;
  private cuePlaybackUntil = 0;
  private searchOperationId?: string;
  private searchMode: "quick" | "deep" = "quick";
  private userSpeaking = false;
  private readonly cueEvents = new VoiceCueEventGuard();
  private readonly voiceCues: VoiceCuePlayback;
  private readonly interruption = new VoiceInterruption();
  private readonly playback: VoicePlayback;
  private readonly capture: VoiceCapture;
  private processing = false;
  private assistantOutputStarted = false;
  private noSpeechFailures: number[] = [];
  private lastNoSpeechNoticeAt = 0;
  private readonly interruptionCandidates = new Map<string, { responseId: string; committed?: boolean; timer?: ReturnType<typeof setTimeout> }>();

  constructor(private readonly options: VoiceSessionOptions) {
    this.voiceCues = options.voiceCues || new LocalVoiceCuePlayer(options.voiceCueSettings, undefined, undefined, undefined, { sessionId: options.sessionId });
    this.capture = new VoiceCapture({
      sessionId: options.sessionId, metadata: options,
      connected: () => this.socket?.readyState === WebSocket.OPEN,
      send: (message) => {
        const candidate = typeof message.utteranceId === "string" ? this.interruptionCandidates.get(message.utteranceId) : undefined;
        this.socket!.send(JSON.stringify(candidate ? { ...message, interruptionResponseId: candidate.responseId } : message));
        this.processing = true;
      },
      onSpeechStart: (interrupt, evidence, utteranceId) => {
        this.userSpeaking = true;
        this.record("voice.session", { stage: "speech-start", mode: interrupt ? "interrupt" : "normal", ...evidence });
        this.record("voice.cue", { stage: "stop", reason: "user-speech" });
        this.voiceCues.stop(0);
        this.cuePlaybackUntil = 0;
        if (interrupt && utteranceId && this.interruption.responseId) {
          const responseId = this.interruption.responseId;
          const previous = this.interruptionCandidates.get(utteranceId);
          if (previous?.timer) clearTimeout(previous.timer);
          this.interruptionCandidates.set(utteranceId, { responseId });
          this.playback.pause(responseId);
          this.record("voice.playback", { stage: "paused", reason: "interruption-candidate", utteranceId });
        }
        this.stopSearchCue(60);
      },
      onFinalize: (id) => {
        this.userSpeaking = false;
        const candidate = this.interruptionCandidates.get(id);
        if (candidate) {
          if (candidate.timer) clearTimeout(candidate.timer);
          candidate.timer = setTimeout(() => {
            if (this.interruptionCandidates.get(id) !== candidate) return;
            this.interruptionCandidates.delete(id);
            if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: "interruption_abandon", responseId: candidate.responseId, utteranceId: id }));
            this.resumeCandidateIfReady(candidate.responseId);
            this.record("voice.playback", { stage: "resumed", reason: "recognition-timeout", utteranceId: id });
          }, 10_000);
        }
        this.playCueOnce("end", id);
        if (this.searchOperationId && this.context) this.voiceCues.startSearchLoop?.(this.context, this.searchOperationId, this.searchMode, this.options.sleepMode);
      },
    });
    this.playback = new VoicePlayback({
      context: () => this.context, responseId: () => this.interruption.responseId,
      isCancelled: (id) => this.interruption.isCancelled(id),
      connected: () => this.socket?.readyState === WebSocket.OPEN,
      send: (message) => this.socket!.send(JSON.stringify(message)),
      beforePlay: () => {
        this.searchOperationId = undefined;
        this.stopSearchCue(0);
        return this.voiceCues.whenIdle?.();
      },
      onComplete: (responseId, playedNaturally) => {
        this.interruption.responseId = undefined;
        this.processing = false; this.assistantOutputStarted = false;
        this.capture.resetGates();
        if (playedNaturally) this.playCueOnce("ready", responseId);
      },
      record: (event, fields) => this.record(event, fields),
    });
  }

  private record(event: string, fields: Record<string, unknown> = {}): void {
    reportDiagnostic(event, { sessionId: this.options.sessionId, responseId: this.interruption.responseId, state: this.context?.state, currentTime: this.context?.currentTime, ...fields });
  }

  private readonly lifetime = new AbortController();

  async start(): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    this.options.onState("connecting");
    this.record("voice.session", { stage: "starting", provider: this.options.provider, sleepMode: this.options.sleepMode, ...this.options.voiceCueSettings });
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (this.lifetime.signal.aborted) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.lifetime.signal.throwIfAborted();
    }
    const settings = this.stream.getAudioTracks?.()[0]?.getSettings?.();
    if (settings) this.record("voice.session", {
      stage: "capture-settings", sampleRate: settings.sampleRate, channels: settings.channelCount,
      echoCancellation: settings.echoCancellation, noiseSuppression: settings.noiseSuppression,
      autoGainControl: settings.autoGainControl,
    });
    this.context = new AudioContext();
    await this.context.resume();
    this.record("voice.session", { stage: "audio-ready", sampleRate: this.context.sampleRate });
    this.context.addEventListener?.("statechange", () => this.record("voice.session", { stage: "audio-state" }));
    this.lifetime.signal.throwIfAborted();
    try {
      this.detector = await (this.options.voiceDetectorFactory || createLocalVoiceDetector)({
        onProcessed: (frame) => {
          if (this.lifetime.signal.aborted || this.socket?.readyState !== WebSocket.OPEN) return;
          this.capture.push(frame.samples, frame.sampleRate, frame.rms, this.assistantOutputStarted,
            this.voiceCues.isOneShotActive?.() ?? false,
            this.voiceCues.isSearchLoopActive?.() || false, frame.now, frame.probability);
        },
        onError: (error) => {
          this.record("voice.error", { stage: "local-detector", error: diagnosticError(error) });
          this.options.onMessage({ kind: "error", message: "本地人声检测失败，语音已停止，请重新连接" });
          this.stop();
        },
      }, this.lifetime.signal);
      if (this.lifetime.signal.aborted) { this.detector.close(); this.detector = undefined; }
      this.lifetime.signal.throwIfAborted();
    } catch (error) {
      this.record("voice.error", { stage: "local-detector-load", error: diagnosticError(error) });
      // stop() clears the active call reference synchronously. Report first so
      // useCall cannot discard a genuine load failure as a stale startup.
      if (!this.lifetime.signal.aborted) this.options.onMessage({ kind: "error", message: "本地人声检测未能启动，语音已停止，请重新连接" });
      this.stop();
      throw error;
    }
    void this.voiceCues.preload(this.context).catch((error) => {
      console.error("[VoiceCue] startup preload failed; playback will retry on the next cue", error);
    });
    this.socket = new WebSocket(this.options.url);
    this.socket.addEventListener("message", (event) => this.handleMessage(String(event.data)));
    this.socket.addEventListener("close", () => this.handleSocketClose());
    this.socket.addEventListener("error", () => this.handleSocketError());

    await new Promise<void>((resolve, reject) => {
      const socket = this.socket!;
      const finish = (error?: unknown) => {
        window.clearTimeout(timeout);
        socket.removeEventListener("open", opened);
        socket.removeEventListener("error", failed);
        socket.removeEventListener("close", failed);
        this.lifetime.signal.removeEventListener("abort", aborted);
        if (error) reject(error); else resolve();
      };
      const opened = () => { this.options.onState("connected"); finish(); };
      const failed = () => finish(new Error("语音连接已关闭"));
      const aborted = () => finish(this.lifetime.signal.reason);
      const timeout = window.setTimeout(() => finish(new Error("语音连接超时")), 8_000);
      socket.addEventListener("open", opened, { once: true });
      socket.addEventListener("error", failed, { once: true });
      socket.addEventListener("close", failed, { once: true });
      this.lifetime.signal.addEventListener("abort", aborted, { once: true });
      if (this.lifetime.signal.aborted) aborted();
    });
    this.lifetime.signal.throwIfAborted();
    this.requestGreeting();

    const source = this.context.createMediaStreamSource(this.stream);
    this.processor = this.context.createScriptProcessor(4096, 1, 1);
    const silentGain = this.context.createGain();
    silentGain.gain.value = 0;
    this.processor.onaudioprocess = (event) => {
      const samples = event.inputBuffer.getChannelData(0);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      const rms = Math.sqrt(sum / samples.length);
      this.options.onLevel(Math.min(1, rms * 6));
      if (this.socket?.readyState !== WebSocket.OPEN) return;
      this.detector?.push(samples, this.context?.sampleRate || 48_000);
    };
    source.connect(this.processor);
    this.processor.connect(silentGain);
    silentGain.connect(this.context.destination);
  }

  stop(): void {
    if (this.lifetime.signal.aborted) return;
    this.record("voice.session", { stage: "stopped" });
    this.lifetime.abort();
    this.detector?.close();
    this.detector = undefined;
    this.capture.clear();
    this.clearInterruptionCandidates();
    this.playback.stopPlayback();
    this.stopSearchCue(0);
    this.voiceCues.stop();
    this.processor?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.socket?.close();
    void this.context?.close();
    this.options.onState("closed");
  }

  requestGreeting(): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({
      type: "greeting",
      sessionId: this.options.sessionId,
      provider: this.options.provider,
      sleepMode: this.options.sleepMode,
      contextRounds: this.options.contextRounds,
    }));
  }

  private handleMessage(raw: string): void {
    if (this.lifetime.signal.aborted) return;
    const message = parseVoiceMessage(raw);
    if (!this.interruption.accepts(message)) return;
    if (message.kind === "interruption_result") {
      const candidate = this.interruptionCandidates.get(message.utteranceId);
      if (!candidate || candidate.responseId !== message.responseId || message.responseId !== this.interruption.responseId) return;
      if (message.confirmed) {
        if (candidate.committed) return;
        candidate.committed = true;
        this.playback.reportInFlightPlaybackProgress(message.responseId);
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: "interruption_commit", responseId: message.responseId, utteranceId: message.utteranceId }));
      } else {
        if (candidate.timer) clearTimeout(candidate.timer);
        this.interruptionCandidates.delete(message.utteranceId);
        this.resumeCandidateIfReady(message.responseId);
      }
      this.options.onMessage(message);
      return;
    }
    if (message.kind === "status") this.record("voice.message", { kind: message.kind, stage: message.stage, state: message.state, responseId: message.responseId, operationId: message.searchOperationId });
    if (message.kind === "response_end" || message.kind === "interrupted") this.record("voice.message", { kind: message.kind, responseId: message.responseId });
    if (message.kind === "error") this.record("voice.error", { stage: "server-message", error: message.code });
    if (message.kind === "status") {
      if (message.stage === "search_complete") {
        if (this.searchOperationId && message.searchOperationId !== this.searchOperationId) {
          this.record("voice.cue", { stage: "skipped", reason: "stale-search-completion", operationId: message.searchOperationId });
          return;
        }
        // A 60 ms fade can overlap the 15 ms assistant playback lead-in.
        // Search completion is therefore a hard source boundary.
        this.stopSearchCue(0);
        this.searchOperationId = undefined;
      } else if (message.stage === "search_plan" || message.stage === "search_quick") {
        if (message.searchOperationId && this.context) {
          this.searchOperationId = message.searchOperationId;
          this.searchMode = "quick";
          if (!this.userSpeaking) this.voiceCues.startSearchLoop?.(this.context, message.searchOperationId, "quick", this.options.sleepMode);
        } else {
          this.stopSearchCue(60);
        }
      } else if (message.stage === "search_read" || message.stage === "search_deep") {
        if (message.searchOperationId && this.context) {
          this.searchOperationId = message.searchOperationId;
          this.searchMode = "deep";
          if (!this.userSpeaking) this.voiceCues.transitionSearchLoop?.(this.context, message.searchOperationId, "deep", this.options.sleepMode);
        } else {
          this.stopSearchCue(60);
        }
      } else if (message.state === "listening") {
        this.searchOperationId = undefined;
        this.stopSearchCue(60);
      }
      if (message.responseId && (message.state === "thinking" || message.state === "speaking")) {
        if (message.responseId !== this.interruption.responseId) {
          if (this.interruptionCandidates.size) {
            this.clearInterruptionCandidates();
            this.interruption.cancel();
            this.playback.stopPlayback();
          }
          this.playback.begin();
          this.assistantOutputStarted = false;
        }
        this.interruption.responseId = message.responseId;
        this.processing = true;
        if (message.state === "speaking") this.assistantOutputStarted = true;
      } else if (message.state === "listening") {
        this.finishTurnIfServerIsListening();
      }
    }
    if (message.kind === "transcript" && message.role === "assistant" && message.text.trim()) {
      this.assistantOutputStarted = true;
    }
    if (message.kind === "audio") {
      if (message.responseId && message.responseId !== this.interruption.responseId) return;
      if (this.playback.hasEnded()) return;
      const responseId = message.responseId || this.interruption.responseId;
      if (!responseId) return;
      if (!this.playback.hasStarted(responseId)) {
        this.record("voice.playback", { stage: "first-audio", reason: "wait-for-cue", responseId, sampleRate: message.sampleRate });
      }
      void this.playback.enqueue(message.audio, message.format, message.sampleRate, responseId, message.sequence)
        .catch((error) => this.record("voice.error", { stage: "playback", responseId, error: diagnosticError(error) }));
    }
    if (message.kind === "response_end") {
      if (message.responseId !== this.interruption.responseId) return;
      this.searchOperationId = undefined;
      this.stopSearchCue(60);
      this.playback.end(message.responseId);
    }
    if (message.kind === "interrupted") {
      const locallyInterrupted = this.interruption.acknowledge(message.responseId);
      if (message.responseId !== this.interruption.responseId && !locallyInterrupted) return;
      if (message.responseId === this.interruption.responseId) {
        this.clearInterruptionCandidates();
        this.searchOperationId = undefined;
        this.voiceCues.stop(0);
        this.stopSearchCue(60);
        this.interruption.cancel();
        this.interruption.acknowledge(message.responseId);
        this.playback.stopPlayback();
        this.processing = false;
        this.assistantOutputStarted = false;
      }
    }
    if (message.kind === "error") {
      this.clearInterruptionCandidates();
      this.searchOperationId = undefined;
      this.userSpeaking = false;
      this.voiceCues.stop(0);
      this.stopSearchCue(60);
      this.playback.stopPlayback();
      this.interruption.responseId = undefined;
      this.playback.begin();
      this.processing = false;
      this.assistantOutputStarted = false;
      this.capture.clear();
      if (message.code === "no_speech") {
        const now = Date.now();
        this.noSpeechFailures = [...this.noSpeechFailures.filter((time) => now - time < 20_000), now];
        if (this.noSpeechFailures.length < 3 || now - this.lastNoSpeechNoticeAt < 15_000) return;
        this.lastNoSpeechNoticeAt = now;
        this.noSpeechFailures = [];
      }
    }
    this.options.onMessage(message);
  }

  private handleSocketClose(): void {
    this.stop();
  }

  private handleSocketError(): void {
    this.clearInterruptionCandidates();
    this.playback.stopPlayback();
    this.searchOperationId = undefined;
    this.voiceCues.stop(0);
    this.record("voice.error", { stage: "socket", error: "network" });
    this.stopSearchCue(0);
    this.options.onMessage({ kind: "error", message: "无法连接豆包语音服务" });
  }

  private interruptCurrentResponse(): void {
    this.clearInterruptionCandidates();
    this.searchOperationId = undefined;
    this.record("voice.playback", { stage: "interrupted", reason: "microphone-gate" });
    this.stopSearchCue(60);
    this.voiceCues.stop(0);
    const responseId = this.interruption.cancel();
    if (responseId) this.playback.reportInFlightPlaybackProgress(responseId);
    this.playback.begin();
    this.processing = false;
    this.assistantOutputStarted = false;
    this.playback.stopPlayback();
    if (responseId && this.socket?.readyState === WebSocket.OPEN) {
      console.debug(`[VoiceCue] ready cue skipped: assistant interrupted, response=${responseId}`);
      this.socket.send(JSON.stringify({ type: "interrupt", responseId }));
    }
  }

  private clearInterruptionCandidates(): void {
    for (const candidate of this.interruptionCandidates.values()) if (candidate.timer) clearTimeout(candidate.timer);
    this.interruptionCandidates.clear();
  }

  private resumeCandidateIfReady(responseId: string): void {
    if (this.lifetime.signal.aborted || responseId !== this.interruption.responseId) return;
    if ([...this.interruptionCandidates.values()].some(candidate => candidate.responseId === responseId)) return;
    this.playback.resume(responseId);
  }

  private finishTurnIfServerIsListening(): void {
    if (!this.interruption.responseId) {
      this.processing = false;
      this.assistantOutputStarted = false;
    }
  }

  private playCueOnce(kind: VoiceCueKind, eventId: string): void {
    if (!this.context) { this.record("voice.cue", { kind, stage: "skipped", reason: "no-context" }); return; }
    this.record("voice.cue", { kind, stage: "requested", operationId: eventId });
    if (!this.cueEvents.claim(kind, eventId)) {
      this.record("voice.cue", { kind, stage: "skipped", reason: "duplicate", operationId: eventId });
      console.debug(`[VoiceCue] duplicate ${kind} cue ignored, event=${eventId}`);
      return;
    }
    const endAt = this.voiceCues.play(this.context, kind, this.options.sleepMode);
    if (endAt === undefined) {
      this.record("voice.cue", { kind, stage: "skipped", reason: "disabled-or-unavailable", operationId: eventId });
      console.debug(`[VoiceCue] ${kind} cue skipped: disabled or unavailable, event=${eventId}`);
      return;
    }
    this.cuePlaybackUntil = Math.max(this.cuePlaybackUntil, endAt);
    console.debug(`[VoiceCue] ${kind} cue triggered, event=${eventId}`);
  }

  private stopSearchCue(fadeMs = 60): void {
    this.record("voice.cue", { stage: "stop-search-request", operationId: this.searchOperationId, durationMs: fadeMs });
    this.voiceCues.stopSearchLoop?.(fadeMs);
  }
}
