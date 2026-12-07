import { bytesToBase64, floatToPcm16, resampleLinear } from "../audio.js";
import {
  AdaptiveVoiceGate,
  INTERRUPT_VOICE_GATE_OPTIONS,
  VOICE_CONTINUATION_WINDOW_MS,
  VOICE_END_SILENCE_MS,
  VoiceUtteranceAccumulator,
} from "../voice-gate.js";
export class PcmPreRoll {
  private chunks: Uint8Array[] = [];
  private durations: number[] = [];

  constructor(private readonly maxFrames = 4, private readonly maxDurationMs = Infinity) {}

  remember(chunk: Uint8Array, durationMs = 0): void {
    this.chunks.push(chunk);
    this.durations.push(durationMs);
    while (this.chunks.length > this.maxFrames ||
      this.durations.reduce((sum, duration) => sum + duration, 0) > this.maxDurationMs) {
      this.chunks.shift();
      this.durations.shift();
    }
  }

  take(): Uint8Array[] {
    const chunks = this.chunks;
    this.chunks = [];
    this.durations = [];
    return chunks;
  }
}

type CaptureOptions = {
  sessionId: string;
  metadata: { provider: string; sleepMode: boolean; contextRounds: number };
  connected: () => boolean;
  send: (message: Record<string, unknown>) => void;
  onSpeechStart: (interrupt: boolean, evidence?: { rms: number; voiceEvidence: boolean; interruptMode: boolean }, utteranceId?: string) => void;
  onFinalize: (utteranceId: string) => void;
};

/** Owns acoustic segmentation and the short-pause logical utterance window. */
export class VoiceCapture {
  private utteranceSequence = 0;
  private pendingUtteranceId?: string;
  private captureUtteranceId?: string;
  private pendingUtteranceFinalizeTimer?: ReturnType<typeof setTimeout>;
  private readonly preRoll = new PcmPreRoll(Infinity, 500);
  private readonly speechAccumulator = new VoiceUtteranceAccumulator();
  private readonly voiceGate = new AdaptiveVoiceGate(INTERRUPT_VOICE_GATE_OPTIONS);
  private captureMode?: "normal" | "interrupt";
  constructor(private readonly options: CaptureOptions) {}

  push(samples: Float32Array, sampleRate: number, rms: number, assistantOutputStarted: boolean, cueActive: boolean, searchCueActive: boolean, now = Date.now(), probability = 0): void {
    const resampled = resampleLinear(samples, sampleRate, 16_000);
    const pcm = floatToPcm16(resampled);
    const bytes = new Uint8Array(pcm.buffer.slice(0));
    const interruptMode = this.captureMode === "interrupt" || (
      !this.captureMode && assistantOutputStarted
    );
    // One chronological buffer/gate prevents an inactive mode from retaining
    // stale audio or a half-confirmed onset from an earlier response.
    const preRoll = this.preRoll;
    const gate = this.voiceGate;
    const voiceEvidence = Number.isFinite(probability) && probability >= 0.6;
    const gateAction = gate.push(rms, now, voiceEvidence, true);
    if (gateAction === "start") {
      this.clearPendingUtteranceFinalizeTimer();
      this.captureMode = interruptMode ? "interrupt" : "normal";
      this.captureUtteranceId = this.pendingUtteranceId || this.captureUtteranceId || this.nextUtteranceId();
      this.options.onSpeechStart(interruptMode, { rms, voiceEvidence, interruptMode }, this.captureUtteranceId);
      for (const chunk of preRoll.take()) {
        this.speechAccumulator.append(chunk, now);
      }
    }
    if (gateAction !== "idle") {
      this.speechAccumulator.append(bytes, now);
    } else {
      // Retain quiet consonants and the model warm-up prefix as well as voiced
      // frames. Retention is bounded by time, even during sustained noise.
      preRoll.remember(bytes, samples.length / sampleRate * 1000);
    }
    if (gateAction === "finish") {
      const utterance = this.speechAccumulator.take();
      this.captureMode = undefined;
      if (utterance) {
        this.queueUtteranceSegment(utterance.audio, utterance.endedAt || Date.now() - VOICE_END_SILENCE_MS);
      }
    }
  }

  resetGates(): void { this.voiceGate.reset(); }

  clear(): void {
    this.clearPendingUtteranceFinalizeTimer();
    this.pendingUtteranceId = undefined;
    this.captureUtteranceId = undefined;
    this.speechAccumulator.clear();
    this.preRoll.take();
    this.captureMode = undefined;
    this.resetGates();
  }

  queueUtteranceSegment(utterance: Uint8Array, endedAt: number): void {
    if (!utterance.byteLength || !this.options.connected()) return;
    const utteranceId = this.pendingUtteranceId || this.captureUtteranceId || this.nextUtteranceId();
    this.appendUtteranceSegment(utterance, utteranceId, endedAt);
    this.clearPendingUtteranceFinalizeTimer();
    let onsetGraceGranted = false;
    const finalizeWhenReady = () => {
      this.pendingUtteranceFinalizeTimer = undefined;
      if (this.pendingUtteranceId !== utteranceId) return;
      // Speech beginning inside the continuation window needs up to six
      // model frames to confirm. Grant that bounded time once, never an
      // unbounded extension for intermittent noise or a stopped microphone.
      if (!onsetGraceGranted && this.voiceGate.hasPendingOnset) {
        onsetGraceGranted = true;
        this.pendingUtteranceFinalizeTimer = setTimeout(finalizeWhenReady, 192);
        return;
      }
      this.finalizeUtterance(utteranceId, endedAt);
    };
    this.pendingUtteranceFinalizeTimer = setTimeout(finalizeWhenReady, VOICE_CONTINUATION_WINDOW_MS);
  }

  private nextUtteranceId(): string {
    this.utteranceSequence += 1;
    return `${this.options.sessionId}:${this.utteranceSequence}`;
  }

  private clearPendingUtteranceFinalizeTimer(): void {
    if (this.pendingUtteranceFinalizeTimer === undefined) return;
    clearTimeout(this.pendingUtteranceFinalizeTimer);
    this.pendingUtteranceFinalizeTimer = undefined;
  }

  appendUtteranceSegment(utterance: Uint8Array, utteranceId: string, endedAt: number): void {
    if (!utterance.byteLength || !this.options.connected()) return;
    const append = this.pendingUtteranceId === utteranceId;
    this.pendingUtteranceId = utteranceId;
    this.options.send({
      type: "utterance",
      audio: bytesToBase64(utterance),
      sessionId: this.options.sessionId,
      provider: this.options.metadata.provider,
      sleepMode: this.options.metadata.sleepMode,
      contextRounds: this.options.metadata.contextRounds,
      utteranceId,
      append,
      finalize: false,
      // Normalize only at the wire boundary; acoustic and continuation timing
      // keep their fractional sample-clock precision.
      endedAt: Math.round(endedAt),
    });
  }

  finalizeUtterance(utteranceId: string, endedAt: number): void {
    if (!this.options.connected() || this.pendingUtteranceId !== utteranceId) return;
    this.pendingUtteranceId = undefined;
    if (this.captureUtteranceId === utteranceId) this.captureUtteranceId = undefined;
    this.options.send({
      type: "utterance_finalize",
      sessionId: this.options.sessionId,
      utteranceId,
      endedAt: Math.round(endedAt),
    });
    this.options.onFinalize(utteranceId);
  }

}
