export type VoiceGateAction = "idle" | "start" | "continue" | "finish";
export const VOICE_END_SILENCE_MS = 700;
// A finished acoustic segment is still part of the same logical turn until this
// continuation window expires.  It is intentionally separate from the VAD
// end-silence threshold: the former is a turn-assembly policy, not a louder or
// slower voice gate.
// Together with the 700 ms VAD silence this gives a 1.2 s natural-pause
// tolerance without adding the previous 1.9 s end-of-turn latency.
export const VOICE_CONTINUATION_WINDOW_MS = 500;

export type VoiceUtterance = {
  audio: Uint8Array;
  endedAt: number;
};

/** Collects adjacent acoustic segments without losing bytes at a short pause. */
export class VoiceUtteranceAccumulator {
  private readonly chunks: Uint8Array[] = [];
  private endedAt?: number;

  append(audio: Uint8Array, endedAt: number): void {
    if (!audio.byteLength) return;
    this.chunks.push(new Uint8Array(audio));
    this.endedAt = endedAt;
  }

  take(): VoiceUtterance | undefined {
    if (!this.chunks.length) return undefined;
    const audio = new Uint8Array(this.chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of this.chunks) {
      audio.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const result = { audio, endedAt: this.endedAt || 0 };
    this.clear();
    return result;
  }

  get byteLength(): number {
    return this.chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  }

  clear(): void {
    this.chunks.length = 0;
    this.endedAt = undefined;
  }
}

type AdaptiveVoiceGateOptions = {
  minThreshold?: number;
  noiseMultiplier?: number;
  consecutiveStartFrames?: number;
  minimumSpeechMs?: number;
  minimumOnsetMs?: number;
  maximumOnsetGapMs?: number;
  requireVoiceEvidence?: boolean;
};

// Model frames are 32 ms: six positive frames confirm 192 ms of speech.
// RMS is deliberately not a second speech classifier in any capture mode.
export const INTERRUPT_VOICE_GATE_OPTIONS: AdaptiveVoiceGateOptions = {
  minThreshold: 0, noiseMultiplier: 0, consecutiveStartFrames: 6,
  minimumSpeechMs: 320, minimumOnsetMs: 160,
  requireVoiceEvidence: true,
};

export class AdaptiveVoiceGate {
  private noiseFloor = 0.006;
  private consecutiveLoud = 0;
  private onsetStartedAt?: number;
  private lastOnsetEvidenceAt = 0;
  private onsetGapUsed = false;
  private speaking = false;
  private startedAt = 0;
  private lastLoudAt = 0;

  constructor(private readonly options: AdaptiveVoiceGateOptions = {}) {}

  push(
    rms: number,
    now: number,
    voiceEvidence = true,
    requireVoiceEvidence = this.options.requireVoiceEvidence ?? false,
  ): VoiceGateAction {
    const threshold = Math.max(
      this.options.minThreshold ?? 0.018,
      this.noiseFloor * (this.options.noiseMultiplier ?? 2.8),
    );
    const loud = rms >= threshold;
    const canStart = loud && (!requireVoiceEvidence || voiceEvidence);
    if (!this.speaking) {
      if (!canStart) {
        // Interrupt confirmation can bridge one short unvoiced consonant, but
        // can never start on that frame or bridge a second rejected frame.
        if (this.onsetStartedAt !== undefined && !this.onsetGapUsed &&
          now - this.lastOnsetEvidenceAt <= (this.options.maximumOnsetGapMs ?? 0)) {
          this.onsetGapUsed = true;
          return "idle";
        }
        this.noiseFloor = this.noiseFloor * 0.96 + Math.min(rms, 0.02) * 0.04;
        this.consecutiveLoud = 0;
        this.onsetStartedAt = undefined;
        this.onsetGapUsed = false;
        return "idle";
      }
      this.onsetStartedAt ??= now;
      this.lastOnsetEvidenceAt = now;
      this.consecutiveLoud += 1;
      if (this.consecutiveLoud < (this.options.consecutiveStartFrames ?? 3) ||
        now - this.onsetStartedAt < (this.options.minimumOnsetMs ?? 0)) return "idle";
      this.speaking = true;
      this.startedAt = now;
      this.lastLoudAt = now;
      return "start";
    }

    if (canStart) this.lastLoudAt = now;
    if (
      now - this.lastLoudAt >= VOICE_END_SILENCE_MS &&
      now - this.startedAt >= (this.options.minimumSpeechMs ?? 320)
    ) {
      this.reset();
      return "finish";
    }
    return "continue";
  }

  get hasPendingOnset(): boolean {
    return !this.speaking && this.onsetStartedAt !== undefined;
  }

  reset(): void {
    this.consecutiveLoud = 0;
    this.onsetStartedAt = undefined;
    this.onsetGapUsed = false;
    this.lastOnsetEvidenceAt = 0;
    this.speaking = false;
    this.startedAt = 0;
    this.lastLoudAt = 0;
  }
}

export type LocalVoiceFrame = {
  samples: Float32Array;
  sampleRate: number;
  rms: number;
  probability: number;
  now: number;
};
export type LocalVoiceDetector = {
  push(samples: Float32Array, sampleRate: number, now?: number): void;
  close(): void;
};
export type LocalVoiceDetectorOptions = {
  onProcessed(frame: LocalVoiceFrame): void;
  onError(error: Error): void;
};

/** The only production speech classifier. All model/runtime assets are local. */
export async function createLocalVoiceDetector(
  options: LocalVoiceDetectorOptions,
  signal?: AbortSignal,
): Promise<LocalVoiceDetector> {
  signal?.throwIfAborted();
  // An absolute same-origin URL also avoids Vite treating a public runtime as
  // source code and adding its development-only ?import transform query.
  const runtimePath = new URL("/voice-vad/ort.wasm.min.mjs", globalThis.location.href).href;
  const ort = await import(/* @vite-ignore */ runtimePath) as typeof import("onnxruntime-web/wasm");
  signal?.throwIfAborted();
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = new URL("/voice-vad/", globalThis.location.href).href;
  const session = await ort.InferenceSession.create("/voice-vad/silero_vad_v6.onnx", {
    executionProviders: ["wasm"], graphOptimizationLevel: "all",
  });
  if (signal?.aborted) { await session.release(); signal.throwIfAborted(); }
  let state = new ort.Tensor("float32", new Float32Array(256), [2, 1, 128]);
  const sr = new ort.Tensor("int64", [16000n]);
  let context = new Float32Array(64);
  let closed = false, draining = false, released = false;
  const queue: Array<{ samples: Float32Array; now: number; queuedAt: number }> = [];
  let inputRate = 0, input = new Float32Array(0), position = 0;
  let frame: number[] = [], streamStartedAt: number | undefined, outputSamples = 0;
  const release = async () => {
    if (released || draining) return;
    released = true;
    state.dispose(); sr.dispose();
    await session.release();
  };
  const close = () => {
    if (closed) return;
    closed = true; queue.length = 0; input = new Float32Array(0); frame = [];
    signal?.removeEventListener("abort", close);
    void release().catch(() => undefined);
  };
  const fail = (error: unknown) => {
    if (closed) return;
    close();
    options.onError(error instanceof Error ? error : new Error(String(error)));
  };
  const drain = async () => {
    if (draining || closed) return;
    draining = true;
    try {
      while (queue.length && !closed) {
        const item = queue.shift()!;
        const withContext = new Float32Array(576);
        withContext.set(context); withContext.set(item.samples, 64);
        const tensor = new ort.Tensor("float32", withContext, [1, 576]);
        let out: Awaited<ReturnType<typeof session.run>>;
        try { out = await session.run({ input: tensor, state, sr }); }
        finally { tensor.dispose(); }
        state.dispose();
        if (!out.stateN || !out.output) throw new Error("本地人声模型返回无效结果");
        state = out.stateN as typeof state;
        const probability = Number(out.output.data[0]);
        out.output.dispose();
        if (!Number.isFinite(probability) || probability < 0 || probability > 1) throw new Error("本地人声模型返回无效概率");
        context = item.samples.slice(-64);
        if (closed) break;
        if (performance.now() - item.queuedAt > 320) throw new Error("本地人声检测处理延迟，请重新连接语音");
        let energy = 0;
        for (const sample of item.samples) energy += sample * sample;
        options.onProcessed({ ...item, sampleRate: 16000, rms: Math.sqrt(energy / 512), probability });
      }
    } catch (error) { fail(error); }
    finally { draining = false; if (closed) void release().catch(() => undefined); }
  };
  signal?.addEventListener("abort", close, { once: true });
  return {
    close,
    push(samples, sampleRate, now = Date.now()) {
      if (closed) return;
      if (!Number.isFinite(sampleRate) || sampleRate < 16000 || (inputRate && inputRate !== sampleRate)) {
        fail(new Error("本地人声检测不支持当前麦克风采样率变化")); return;
      }
      inputRate = sampleRate;
      streamStartedAt ??= now - samples.length / sampleRate * 1000;
      const combined = new Float32Array(input.length + samples.length);
      combined.set(input); combined.set(samples, input.length); input = combined;
      const ratio = sampleRate / 16000;
      // Preserve fractional position and the boundary sample across callbacks.
      while (position + 1 < input.length) {
        const index = Math.floor(position), fraction = position - index;
        frame.push(input[index] * (1 - fraction) + input[index + 1] * fraction);
        position += ratio;
        if (frame.length === 512) {
          outputSamples += 512;
          if (queue.length >= 10) { fail(new Error("本地人声检测处理积压，请重新连接语音")); return; }
          queue.push({ samples: Float32Array.from(frame), now: streamStartedAt + outputSamples / 16, queuedAt: performance.now() });
          frame = [];
        }
      }
      const consumed = Math.min(Math.floor(position), input.length - 1);
      input = input.slice(consumed); position -= consumed;
      void drain();
    },
  };
}
