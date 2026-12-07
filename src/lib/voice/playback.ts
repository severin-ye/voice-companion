import { base64ToBytes, pcm16BytesToFloat32, StreamingLinearResampler } from "../audio.js";

type PlaybackOptions = {
  context: () => AudioContext | undefined;
  responseId: () => string | undefined;
  isCancelled: (responseId: string) => boolean;
  connected: () => boolean;
  send: (message: Record<string, unknown>) => void;
  beforePlay: () => void | Promise<void>;
  onComplete: (responseId: string, playedNaturally: boolean) => void;
  record: (event: string, fields: Record<string, unknown>) => void;
};

type PlaybackChunk = {
  responseId: string;
  sequence?: number;
  byteLength: number;
  audio: AudioBuffer;
  offset: number;
  startAt: number;
  duration: number;
};

/** Owns audio decoding, queued sources, played-byte receipts and natural completion. */
export class VoicePlayback {
  private playhead = 0;
  private readonly activeSources = new Set<AudioBufferSourceNode>();
  private readonly sourcePlaybackSequence = new Map<AudioBufferSourceNode, PlaybackChunk>();
  private pausedResponseId?: string;
  private pauseRevision = 0;
  private pausedChunks: PlaybackChunk[] = [];
  private enqueueTail?: Promise<void>;
  private readonly lastReportedPlaybackSequence = new Map<string, { sequence: number; playedBytes?: number }>();
  private readonly pendingAudioByResponse = new Map<string, number>();
  private playbackResampler?: {
    responseId: string;
    sourceRate: number;
    targetRate: number;
    value: StreamingLinearResampler;
  };
  private playbackEpoch = 0;
  private playbackReportedResponseId?: string;
  private responseEndedId?: string;
  private playbackCompleteSentResponseId?: string;
  constructor(private readonly options: PlaybackOptions) {}
  private get context() { return this.options.context(); }
  private get activeResponseId() { return this.options.responseId(); }

  begin(): void {
    this.playbackReportedResponseId = undefined;
    this.responseEndedId = undefined;
    this.playbackCompleteSentResponseId = undefined;
  }
  hasStarted(responseId: string): boolean { return this.playbackReportedResponseId === responseId; }
  hasEnded(): boolean { return Boolean(this.responseEndedId); }
  end(responseId: string): void { this.responseEndedId = responseId; this.completePlaybackIfReady(); }

  async enqueue(encoded: string, format: "mp3" | "pcm_s16le", sampleRate: number, responseId: string, sequence?: number): Promise<void> {
    const epoch = this.playbackEpoch;
    this.pendingAudioByResponse.set(responseId, (this.pendingAudioByResponse.get(responseId) || 0) + 1);
    const play = () => {
      if (epoch !== this.playbackEpoch) return;
      return this.playAudio(encoded, format, sampleRate, responseId, epoch, sequence);
    };
    const queued = this.enqueueTail ? this.enqueueTail.then(play) : Promise.resolve(play());
    const tail = queued.catch(() => undefined);
    this.enqueueTail = tail;
    try {
      await queued;
    } finally {
      if (this.enqueueTail === tail) this.enqueueTail = undefined;
      const pending = this.pendingAudioByResponse.get(responseId) || 0;
      if (pending <= 1) this.pendingAudioByResponse.delete(responseId);
      else this.pendingAudioByResponse.set(responseId, pending - 1);
      this.completePlaybackIfReady();
    }
  }

  async playAudio(
    encoded: string,
    format: "mp3" | "pcm_s16le",
    sampleRate: number,
    responseId = this.activeResponseId,
    epoch = this.playbackEpoch,
    sequence?: number,
  ): Promise<void> {
    if (!this.context) return;
    const bytes = base64ToBytes(encoded);
    let audio: AudioBuffer;
    if (format === "pcm_s16le") {
      let samples = pcm16BytesToFloat32(bytes);
      if (!samples.length) return;
      const targetRate = this.context.sampleRate || sampleRate;
      if (targetRate !== sampleRate) {
        let resampler = this.playbackResampler;
        if (
          !resampler ||
          resampler.responseId !== responseId ||
          resampler.sourceRate !== sampleRate ||
          resampler.targetRate !== targetRate
        ) {
          resampler = {
            responseId: responseId || "",
            sourceRate: sampleRate,
            targetRate,
            value: new StreamingLinearResampler(sampleRate, targetRate),
          };
          this.playbackResampler = resampler;
        }
        samples = resampler.value.push(samples);
        if (!samples.length) return;
      }
      audio = this.context.createBuffer(1, samples.length, targetRate);
      audio.getChannelData(0).set(samples);
    } else {
      const exact = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      audio = await this.context.decodeAudioData(exact as ArrayBuffer);
    }
    if (
      epoch !== this.playbackEpoch ||
      !responseId ||
      responseId !== this.activeResponseId ||
      this.options.isCancelled(responseId)
    ) return;
    const waiting = this.options.beforePlay();
    if (waiting) await waiting;
    // An interruption while waiting for the end cue must not revive queued speech.
    if (epoch !== this.playbackEpoch || responseId !== this.activeResponseId || this.options.isCancelled(responseId)) return;
    const chunk: PlaybackChunk = { responseId, sequence, byteLength: bytes.byteLength, audio, offset: 0, startAt: 0, duration: audio.duration };
    if (this.pausedResponseId === responseId) {
      this.pausedChunks.push(chunk);
      return;
    }
    this.schedule(chunk);
  }

  private schedule(chunk: PlaybackChunk): void {
    if (!this.context) return;
    const source = this.context.createBufferSource();
    source.buffer = chunk.audio;
    source.connect(this.context.destination);
    const startAt = Math.max(this.context.currentTime + 0.015, this.playhead);
    source.start(startAt, chunk.offset);
    if (
      this.activeResponseId &&
      this.playbackReportedResponseId !== this.activeResponseId &&
      this.options.connected()
    ) {
      this.options.record("voice.playback", { stage: "started", bytes: chunk.byteLength, sampleRate: this.context.sampleRate });
      this.playbackReportedResponseId = this.activeResponseId;
      this.options.send({
        type: "playback_started",
        responseId: this.activeResponseId,
      });
    }
    this.activeSources.add(source);
    this.sourcePlaybackSequence.set(source, { ...chunk, startAt });
    this.playhead = startAt + chunk.duration - chunk.offset;
    source.addEventListener("ended", () => {
      this.activeSources.delete(source);
      const playback = this.sourcePlaybackSequence.get(source);
      this.sourcePlaybackSequence.delete(source);
      if (playback) {
        this.reportPlaybackProgress(playback.responseId, playback.sequence);
        this.completePlaybackIfReady();
      }
    }, { once: true });
  }

  /** Pause only output nodes: capture shares this AudioContext and must keep running. */
  pause(responseId: string): void {
    this.pauseRevision += 1;
    if (!this.context || this.pausedResponseId === responseId) return;
    this.pausedResponseId = responseId;
    for (const [source, chunk] of this.sourcePlaybackSequence) {
      if (chunk.responseId !== responseId) continue;
      const elapsed = Math.max(0, this.context.currentTime - chunk.startAt);
      this.pausedChunks.push({ ...chunk, offset: Math.min(chunk.duration, chunk.offset + elapsed) });
      // Remove before stop: its ended callback must not count a pause as playback.
      this.sourcePlaybackSequence.delete(source);
      this.activeSources.delete(source);
      try { source.stop(); } catch { /* Already ended. */ }
    }
    this.playhead = this.context.currentTime;
  }

  resume(responseId: string): void {
    if (this.pausedResponseId !== responseId) return;
    const revision = this.pauseRevision;
    const epoch = this.playbackEpoch;
    const finish = () => {
      if (revision !== this.pauseRevision || epoch !== this.playbackEpoch || this.pausedResponseId !== responseId) return;
      this.pausedResponseId = undefined;
      const chunks = this.pausedChunks;
      this.pausedChunks = [];
      if (responseId !== this.activeResponseId || this.options.isCancelled(responseId)) return;
      for (const chunk of chunks) this.schedule(chunk);
      this.completePlaybackIfReady();
    };
    const waiting = this.options.beforePlay();
    if (waiting) void waiting.then(finish).catch(() => this.options.record("voice.playback", { stage: "resume-failed", responseId }));
    else finish();
  }

  isPlaybackActive(): boolean {
    const pendingAudio = this.activeResponseId
      ? this.pendingAudioByResponse.get(this.activeResponseId) || 0
      : 0;
    return Boolean(
      this.pausedResponseId ||
      pendingAudio ||
      this.activeSources.size ||
      (this.context && this.context.currentTime + 0.01 < this.playhead),
    );
  }

  stopPlayback(): void {
    this.playbackEpoch += 1;
    this.pausedResponseId = undefined;
    this.pausedChunks = [];
    this.enqueueTail = undefined;
    this.playbackResampler = undefined;
    this.begin();
    this.lastReportedPlaybackSequence.clear();
    for (const source of this.activeSources) {
      this.sourcePlaybackSequence.delete(source);
      try {
        source.stop();
      } catch {
        // The source may already have ended between the set snapshot and stop().
      }
    }
    this.activeSources.clear();
    if (this.context) this.playhead = this.context.currentTime;
  }

  completePlaybackIfReady(): void {
    if (
      !this.responseEndedId ||
      this.responseEndedId !== this.activeResponseId ||
      this.isPlaybackActive()
    ) return;
    const responseId = this.responseEndedId;
    if (this.playbackCompleteSentResponseId === responseId) return;
    this.playbackCompleteSentResponseId = responseId;
    if (this.options.connected()) {
      this.options.send({ type: "playback_complete", responseId });
    }
    const playedNaturally = this.playbackReportedResponseId === responseId;
    this.options.record("voice.playback", { stage: "completed", responseId, started: playedNaturally });
    this.responseEndedId = undefined;
    this.playbackReportedResponseId = undefined;
    this.lastReportedPlaybackSequence.delete(responseId);
    this.options.onComplete(responseId, playedNaturally);
  }

  private reportPlaybackProgress(responseId: string, sequence?: number): void {
    this.reportPlaybackProgressWithBytes(responseId, sequence);
  }

  reportInFlightPlaybackProgress(responseId: string): void {
    if (!this.context) return;
    const now = this.context.currentTime;
    let candidate: PlaybackChunk | undefined;
    for (const playback of [...this.sourcePlaybackSequence.values(), ...this.pausedChunks]) {
      if (playback.responseId !== responseId || playback.sequence === undefined) continue;
      if (this.pausedResponseId === responseId && playback.offset <= 0) continue;
      if (this.pausedResponseId !== responseId && now < playback.startAt) continue;
      if (!candidate || playback.startAt > candidate.startAt) candidate = playback;
    }
    if (!candidate) return;
    const offset = candidate.offset;
    const elapsed = this.pausedResponseId === responseId ? offset : offset + Math.max(0, now - candidate.startAt);
    const ratio = candidate.duration > 0
      ? Math.min(1, Math.max(0, elapsed / candidate.duration))
      : 1;
    const playedBytes = Math.min(candidate.byteLength, Math.floor(candidate.byteLength * ratio));
    if (playedBytes <= 0) return;
    this.reportPlaybackProgressWithBytes(responseId, candidate.sequence, playedBytes);
  }

  private reportPlaybackProgressWithBytes(responseId: string, sequence?: number, playedBytes?: number): void {
    if (sequence === undefined || !Number.isFinite(sequence)) return;
    const normalized = Math.floor(sequence);
    const previous = this.lastReportedPlaybackSequence.get(responseId);
    if (previous && (normalized < previous.sequence || (normalized === previous.sequence &&
      (previous.playedBytes === undefined || (playedBytes !== undefined && playedBytes <= previous.playedBytes))))) return;
    this.lastReportedPlaybackSequence.set(responseId, { sequence: normalized, playedBytes });
    if (this.options.connected()) {
      const payload: Record<string, number | string> = {
        type: "playback_progress",
        responseId,
        sequence: normalized,
      };
      if (playedBytes !== undefined && Number.isFinite(playedBytes)) {
        payload.playedBytes = Math.max(0, Math.floor(playedBytes));
      }
      this.options.send(payload);
    }
  }

}
