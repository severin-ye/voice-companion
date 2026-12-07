import { reportDiagnostic } from "./diagnostics.js";
import { diagnosticError } from "../../shared/diagnostics.js";
import {createNativeCueOutput,type NativeCueOutput} from "./native-cue-output.js";

export type VoiceCueKind = "ready" | "end";
export type SearchCueMode = "quick" | "deep";

export type VoiceCueSettings = {
  enabled: boolean;
  readyEnabled: boolean;
  endEnabled: boolean;
  volume: number;
  searchEnabled: boolean;
  searchVolume: number;
};

export const VOICE_CUE_STORAGE_KEY = "sumoer.voice-cues.v1";
export const DEFAULT_VOICE_CUE_SETTINGS: VoiceCueSettings = {
  enabled: true,
  readyEnabled: true,
  endEnabled: true,
  volume: 0.85,
  searchEnabled: true,
  searchVolume: 0.45,
};

const CUE_URLS: Record<VoiceCueKind | `search-${SearchCueMode}`, string> = {
  ready: "/voice-cues/ready.wav",
  end: "/voice-cues/end.wav",
  "search-quick": "/voice-cues/search-quick.wav",
  "search-deep": "/voice-cues/search-deep.wav",
};

const CUE_PROFILE: Record<"normal" | "sleep", Record<VoiceCueKind, number>> = {
  // Normalize the bundled masters by perceived level before applying the user
  // volume. End remains over 6 dB gentler by RMS, despite its higher peak gain.
  normal: { ready: 1.35, end: 2.7 },
  sleep: { ready: 1.15, end: 2.3 },
};

const SEARCH_CADENCE_MS: Record<SearchCueMode, number> = { quick: 1_300, deep: 2_800 };
// Page turns are sparse recordings with a much lower RMS than speech. These
// mode-specific gains bring their peaks into an audible range without changing
// the user's independent search-volume setting.
const SEARCH_PROFILE: Record<SearchCueMode, number> = { quick: 1.35, deep: 1.7 };
const SLEEP_ATTENUATION = 10 ** (-4 / 20);

type VoiceCueLogger = Pick<Console, "debug" | "info" | "warn" | "error">;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function clampVolume(value: unknown): number {
  const volume = Number(value);
  if (!Number.isFinite(volume)) return DEFAULT_VOICE_CUE_SETTINGS.volume;
  return Math.min(1, Math.max(0, volume));
}

function clampSearchVolume(value: unknown): number {
  const volume = Number(value);
  if (!Number.isFinite(volume)) return DEFAULT_VOICE_CUE_SETTINGS.searchVolume;
  return Math.min(1, Math.max(0, volume));
}

export function normalizeVoiceCueSettings(value: unknown): VoiceCueSettings {
  const input = value && typeof value === "object" ? value as Partial<VoiceCueSettings> : {};
  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : DEFAULT_VOICE_CUE_SETTINGS.enabled,
    readyEnabled: typeof input.readyEnabled === "boolean"
      ? input.readyEnabled
      : DEFAULT_VOICE_CUE_SETTINGS.readyEnabled,
    endEnabled: typeof input.endEnabled === "boolean"
      ? input.endEnabled
      : DEFAULT_VOICE_CUE_SETTINGS.endEnabled,
    volume: clampVolume(input.volume),
    searchEnabled: typeof input.searchEnabled === "boolean"
      ? input.searchEnabled
      : DEFAULT_VOICE_CUE_SETTINGS.searchEnabled,
    searchVolume: clampSearchVolume(input.searchVolume),
  };
}

export function loadVoiceCueSettings(storage?: StorageLike): VoiceCueSettings {
  if (!storage) return { ...DEFAULT_VOICE_CUE_SETTINGS };
  try {
    const saved = storage.getItem(VOICE_CUE_STORAGE_KEY);
    return saved ? normalizeVoiceCueSettings(JSON.parse(saved)) : { ...DEFAULT_VOICE_CUE_SETTINGS };
  } catch {
    return { ...DEFAULT_VOICE_CUE_SETTINGS };
  }
}

export function saveVoiceCueSettings(storage: StorageLike | undefined, settings: VoiceCueSettings): void {
  if (!storage) return;
  storage.setItem(VOICE_CUE_STORAGE_KEY, JSON.stringify(normalizeVoiceCueSettings(settings)));
}

export interface VoiceCuePlayback {
  whenIdle?(): Promise<void> | undefined;
  isOneShotActive?(): boolean;
  preload(context: AudioContext): Promise<void>;
  play(context: AudioContext, kind: VoiceCueKind, sleepMode: boolean): number | undefined;
  startSearchLoop?(context: AudioContext, operationId: string, mode: SearchCueMode, sleepMode: boolean): void;
  transitionSearchLoop?(context: AudioContext, operationId: string, mode: SearchCueMode, sleepMode: boolean): void;
  stopSearchLoop?(fadeMs?: number): void;
  isSearchLoopActive?(): boolean;
  stop(fadeMs?: number): void;
}

export interface VoiceCueTimers {
  setTimeout(handler: () => void, timeoutMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export class LocalVoiceCuePlayer implements VoiceCuePlayback {
  private context?: AudioContext;
  private preloadPromise?: Promise<void>;
  private readonly buffers = new Map<VoiceCueKind | `search-${SearchCueMode}`, AudioBuffer>();
  private readonly activeSources = new Set<AudioBufferSourceNode>();
  private readonly activeSourceGains = new Map<AudioBufferSourceNode, GainNode>();
  private readonly searchSources = new Set<AudioBufferSourceNode>();
  private readonly searchSourceGains = new Map<AudioBufferSourceNode, GainNode>();
  private readonly searchStoppedSources = new Set<AudioBufferSourceNode>();
  private searchFadeUntil = 0;
  private searchStartNotBefore = 0;
  private nativeReady=false;
  private nativePrepared=false;
  private nativePreparation?:Promise<void>;
  private readonly nativeSources=new Map<string,"one-shot"|"search">();

  constructor(
    private readonly settings: VoiceCueSettings = DEFAULT_VOICE_CUE_SETTINGS,
    private readonly fetchAudio: typeof fetch = (input, init) => fetch(input, init),
    private readonly logger: VoiceCueLogger = console,
    private readonly timers: VoiceCueTimers = {
      setTimeout: (handler, timeoutMs) => globalThis.setTimeout(handler, timeoutMs),
      clearTimeout: (handle) => globalThis.clearTimeout(handle),
    },
    private readonly diagnosticFields: Record<string, unknown> = {},
    private readonly nativeOutput:NativeCueOutput|undefined=createNativeCueOutput(),
  ) {}

  private record(stage: string, fields: Record<string, unknown> = {}): void {
    reportDiagnostic("voice.cue", { ...this.diagnosticFields, stage, state: this.context?.state, currentTime: this.context?.currentTime, ...fields });
  }

  private observeSignal(context: AudioContext, source: AudioBufferSourceNode, gain: GainNode, kind: string): void {
    // This measures the audio graph, never the physical speaker or microphone.
    if (!context.createAnalyser) return;
    try {
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      gain.connect(analyser);
      const values = new Float32Array(analyser.fftSize);
      let peak = 0, count = 0, finished = false;
      const sample = () => {
        try {
          analyser.getFloatTimeDomainData(values);
          for (const value of values) peak = Math.max(peak, Math.abs(value));
          count += 1;
        } catch {}
      };
      const timer = globalThis.setInterval(sample, 40);
      const finish = () => {
        if (finished) return;
        finished = true;
        globalThis.clearInterval(timer);
        globalThis.clearTimeout(timeout);
        sample();
        this.record("signal", { kind, peak, count, gain: gain.gain.value });
        try { gain.disconnect(analyser); analyser.disconnect(); } catch {}
      };
      const timeout = globalThis.setTimeout(finish, 3500);
      source.addEventListener("ended", finish, { once: true });
    } catch (error) { this.record("probe-failed", { kind, error: diagnosticError(error) }); }
  }

  private oneShotGeneration = 0;
  private searchGeneration = 0;
  private readonly pendingKinds = new Set<VoiceCueKind>();
  private readonly idleWaiters = new Set<() => void>();

  isOneShotActive(): boolean {
    return Boolean(this.activeSources.size || this.pendingKinds.size || [...this.nativeSources.values()].includes("one-shot"));
  }

  whenIdle(): Promise<void> | undefined {
    if (!this.isOneShotActive()) return;
    return new Promise<void>((resolve) => {
      const finish = () => { clearTimeout(timer); this.idleWaiters.delete(finish); resolve(); };
      // A blocked audio context or stalled asset fetch must not hold speech forever.
      const timer = setTimeout(() => {
        this.record("wait-timeout", { reason: "one-shot-unavailable" });
        this.stop(0);
      }, 2_000);
      this.idleWaiters.add(finish);
    });
  }

  private notifyIdle(): void {
    if (!this.isOneShotActive()) for (const finish of [...this.idleWaiters]) finish();
  }
  private searchLoop?: {
    context: AudioContext;
    operationId: string;
    mode: SearchCueMode;
    sleepMode: boolean;
    generation: number;
    nextStartAt?: number;
    timer?: ReturnType<typeof setTimeout>;
    resumePending?: Promise<void>;
  };
  private pendingSearch?: { context: AudioContext; operationId: string; mode: SearchCueMode; sleepMode: boolean; generation: number };
  private pendingSearchStartTimer?: ReturnType<typeof setTimeout>;

  private cueUrl(path: string): string {
    const origin = typeof location !== "undefined" ? location.origin : undefined;
    return origin && origin !== "null" ? new URL(path, origin).toString() : path;
  }

  preload(context: AudioContext): Promise<void> {
    if (this.context && this.context !== context) {
      this.buffers.clear();
      this.preloadPromise = undefined;
    }
    this.context = context;
    this.preloadPromise ??= Promise.all(
      (Object.entries(CUE_URLS) as Array<[VoiceCueKind | `search-${SearchCueMode}`, string]>).map(async ([kind, url]) => {
        const resolvedUrl = this.cueUrl(url);
        const response = await this.fetchAudio(resolvedUrl, { cache: "force-cache" });
        this.record("load", { kind, httpStatus: response.status });
        if (!response.ok) throw new Error(`无法预载语音提示音：${kind}（HTTP ${response.status}，${resolvedUrl}）`);
        const bytes = await response.arrayBuffer();
        this.buffers.set(kind, await context.decodeAudioData(bytes.slice(0)));
        this.record("decoded", { kind, bytes: bytes.byteLength, duration: this.buffers.get(kind)?.duration });
      }),
    ).then(() => {
      this.logger.info(`[VoiceCue] preload ready: ${this.buffers.size}/${Object.keys(CUE_URLS).length} assets`);
    }).catch((error) => {
      this.preloadPromise = undefined;
      this.record("preload-failed", { error: diagnosticError(error) });
      this.logger.error("[VoiceCue] preload failed; the next cue will retry", error);
      throw error;
    });
    this.nativePreparation??=Promise.resolve(this.nativeOutput?.prepare()).then(ready=>{this.nativeReady=Boolean(ready);this.record("output-ready",{reason:ready?"windows":"browser"});}).catch(()=>{this.nativeReady=false;this.record("output-unavailable",{reason:"windows"});}).finally(()=>{this.nativePrepared=true;});
    return Promise.all([this.preloadPromise,this.nativePreparation]).then(()=>undefined);
  }

  private startNativeCue(kind:VoiceCueKind|`search-${SearchCueMode}`,gain:number,mode:"one-shot"|"search"):void{
    const id=crypto.randomUUID();this.nativeSources.set(id,mode);
    this.record("requested",{kind,gain,reason:"windows"});
    void this.nativeOutput!.play(id,kind,gain).then(()=>{if(this.nativeSources.has(id))this.record("ended",{kind,reason:"windows"});}).catch(error=>{if(this.nativeSources.has(id)){this.record("output-failed",{kind,error:diagnosticError(error)});this.logger.error("[VoiceCue] Windows cue output failed",error);}}).finally(()=>{this.nativeSources.delete(id);this.notifyIdle();});
  }

  private stopNativeCues(mode?:"one-shot"|"search"):void{
    for(const [id,sourceMode] of this.nativeSources){if(mode&&sourceMode!==mode)continue;this.nativeSources.delete(id);this.nativeOutput?.stop(id);}this.notifyIdle();
  }

  play(context: AudioContext, kind: VoiceCueKind, sleepMode: boolean): number | undefined {
    const enabled = this.settings.enabled
      && (kind === "ready" ? this.settings.readyEnabled : this.settings.endEnabled);
    if (!enabled) { this.record("skipped", { kind, reason: "disabled", enabled: this.settings.enabled }); return undefined; }
    const buffer = this.buffers.get(kind);
    if (!buffer || this.context !== context || (this.nativeOutput && !this.nativePrepared)) {
      this.queueAfterPreload(context, kind, sleepMode);
      // Do not lose the first event while the assets are loading. This short
      // guard window affects echo rejection only; it never blocks ASR/listening.
      return context.currentTime + 0.75;
    }
    return this.startCue(context, kind, sleepMode, buffer);
  }

  startSearchLoop(context: AudioContext, operationId: string, mode: SearchCueMode, sleepMode: boolean): void {
    if (!operationId || !this.settings.enabled || !this.settings.searchEnabled) { this.record("skipped", { kind: `search-${mode}`, operationId, reason: "disabled-or-missing-operation" }); return; }
    if (this.searchLoop?.operationId === operationId && this.searchLoop.mode === mode) {
      this.logger.debug(`[VoiceCue] duplicate search loop ignored, operation=${operationId}, mode=${mode}`);
      return;
    }
    if (this.pendingSearch?.operationId === operationId && this.pendingSearch.mode === mode) {
      this.logger.debug(`[VoiceCue] duplicate search loop ignored, operation=${operationId}, mode=${mode}`);
      return;
    }
    let delayMs = 0;
    if (this.searchLoop || this.pendingSearch || this.searchSources.size) delayMs = this.stopSearchLoop(60);
    this.context = context;
    const request = { context, operationId, mode, sleepMode };
    if (delayMs > 0) {
      const generation = this.searchGeneration;
      this.pendingSearch = { ...request, generation };
      this.pendingSearchStartTimer = this.timers.setTimeout(() => {
        this.pendingSearchStartTimer = undefined;
        if (generation !== this.searchGeneration || !this.pendingSearch) return;
        const pending = this.pendingSearch;
        this.pendingSearch = undefined;
        this.queueOrStartSearch(pending.context, pending.operationId, pending.mode, pending.sleepMode, generation);
      }, delayMs);
      return;
    }
    this.queueOrStartSearch(context, operationId, mode, sleepMode, this.searchGeneration);
  }

  private queueOrStartSearch(context: AudioContext, operationId: string, mode: SearchCueMode, sleepMode: boolean, generation: number): void {
    if (generation !== this.searchGeneration) return;
    const buffer = this.buffers.get(`search-${mode}`);
    if (buffer && (!this.nativeOutput || this.nativePrepared)) {
      this.beginSearchLoop(context, operationId, mode, sleepMode, generation);
      return;
    }
    this.pendingSearch = { context, operationId, mode, sleepMode, generation };
    this.logger.debug(`[VoiceCue] search loop queued until preload completes, operation=${operationId}`);
    void this.preload(context)
      .catch(async () => {
        if (generation !== this.searchGeneration) throw new Error("search preload cancelled");
        this.logger.warn(`[VoiceCue] retrying preload for queued search loop, operation=${operationId}`);
        await this.preload(context);
      })
      .then(() => {
        const pending = this.pendingSearch;
        if (!pending || pending.generation !== this.searchGeneration || pending.generation !== generation) return;
        this.pendingSearch = undefined;
        this.beginSearchLoop(pending.context, pending.operationId, pending.mode, pending.sleepMode, pending.generation);
      })
      .catch((error) => {
        if (this.pendingSearch?.generation === generation) this.pendingSearch = undefined;
        this.logger.error("[VoiceCue] queued search loop could not preload", error);
      });
  }

  transitionSearchLoop(context: AudioContext, operationId: string, mode: SearchCueMode, sleepMode: boolean): void {
    if (this.searchLoop?.operationId === operationId && this.searchLoop.mode === mode) {
      this.logger.debug(`[VoiceCue] duplicate search transition ignored, operation=${operationId}, mode=${mode}`);
      return;
    }
    this.logger.debug(`[VoiceCue] search transition, operation=${operationId}, mode=${mode}`);
    this.startSearchLoop(context, operationId, mode, sleepMode);
  }

  isSearchLoopActive(): boolean {
    return Boolean(this.searchLoop || this.pendingSearch || this.pendingSearchStartTimer !== undefined || this.searchSources.size);
  }

  private beginSearchLoop(context: AudioContext, operationId: string, mode: SearchCueMode, sleepMode: boolean, generation: number): void {
    this.searchLoop = { context, operationId, mode, sleepMode, generation };
    this.logger.debug(`[VoiceCue] search loop started, operation=${operationId}, mode=${mode}`);
    this.playSearchOneShot();
  }

  private playSearchOneShot(): void {
    const loop = this.searchLoop;
    if (!loop || loop.generation !== this.searchGeneration) return;
    const buffer = this.buffers.get(`search-${loop.mode}`);
    if (!buffer) return;
    if(this.nativeReady){
      this.startNativeCue(`search-${loop.mode}`,clampSearchVolume(this.settings.searchVolume)*SEARCH_PROFILE[loop.mode]*(loop.sleepMode?SLEEP_ATTENUATION:1),"search");
      this.scheduleSearchTimer(loop,SEARCH_CADENCE_MS[loop.mode]);return;
    }
    if (loop.context.state === "suspended") {
      if (!loop.resumePending) {
        try {
          const resumeAttempt = Promise.resolve(loop.context.resume());
          loop.resumePending = resumeAttempt;
          resumeAttempt
            .then(() => {
              if (
                this.searchLoop !== loop
                || loop.generation !== this.searchGeneration
                || loop.resumePending !== resumeAttempt
              ) return;
              loop.resumePending = undefined;
              if (loop.context.state === "running") {
                if (loop.timer !== undefined) this.timers.clearTimeout(loop.timer);
                loop.timer = undefined;
                this.playSearchOneShot();
              }
            })
            .catch((error) => {
              if (
                this.searchLoop !== loop
                || loop.generation !== this.searchGeneration
                || loop.resumePending !== resumeAttempt
              ) return;
              loop.resumePending = undefined;
              this.logger.error("[VoiceCue] AudioContext resume failed", error);
            });
        } catch (error) {
          this.logger.error("[VoiceCue] AudioContext resume failed", error);
        }
      }
      this.scheduleSearchTimer(loop, SEARCH_CADENCE_MS[loop.mode]);
      return;
    }
    // A browser may report running before an earlier resume promise settles.
    // Let the running audio clock win and ignore that late promise callback.
    loop.resumePending = undefined;
    const source = loop.context.createBufferSource();
    const gain = loop.context.createGain();
    source.buffer = buffer;
    const profileGain = SEARCH_PROFILE[loop.mode] * (loop.sleepMode ? SLEEP_ATTENUATION : 1);
    gain.gain.value = clampSearchVolume(this.settings.searchVolume) * profileGain;
    source.connect(gain);
    gain.connect(loop.context.destination);
    const startAt = Math.max(loop.context.currentTime + 0.012, this.searchStartNotBefore, loop.nextStartAt || 0);
    source.start(startAt);
    this.record("started", { kind: `search-${loop.mode}`, operationId: loop.operationId, gain: gain.gain.value, duration: buffer.duration });
    this.observeSignal(loop.context, source, gain, `search-${loop.mode}`);
    loop.nextStartAt = startAt + SEARCH_CADENCE_MS[loop.mode] / 1_000;
    this.searchSources.add(source);
    this.searchSourceGains.set(source, gain);
    source.addEventListener("ended", () => {
      this.searchSources.delete(source);
      this.searchSourceGains.delete(source);
      this.searchStoppedSources.delete(source);
      if (![...this.searchSources].some((candidate) => this.searchStoppedSources.has(candidate))) this.searchFadeUntil = 0;
    }, { once: true });
    this.scheduleSearchTimer(loop, SEARCH_CADENCE_MS[loop.mode]);
  }

  private scheduleSearchTimer(loop: NonNullable<LocalVoiceCuePlayer["searchLoop"]>, delayMs: number): void {
    if (loop.timer !== undefined) return;
    loop.timer = this.timers.setTimeout(() => {
      if (this.searchLoop !== loop || loop.generation !== this.searchGeneration) return;
      loop.timer = undefined;
      this.playSearchOneShot();
    }, delayMs);
  }

  stopSearchLoop(fadeMs = 60): number {
    this.stopNativeCues("search");
    const hadSearch = Boolean(this.searchLoop || this.pendingSearch || this.pendingSearchStartTimer !== undefined || this.searchSources.size);
    if (hadSearch) this.record("stop-search", { operationId: this.searchLoop?.operationId || this.pendingSearch?.operationId, durationMs: fadeMs, active: this.searchSources.size });
    this.searchGeneration += 1;
    if (this.searchLoop?.timer !== undefined) this.timers.clearTimeout(this.searchLoop.timer);
    if (this.pendingSearchStartTimer !== undefined) {
      this.timers.clearTimeout(this.pendingSearchStartTimer);
      this.pendingSearchStartTimer = undefined;
    }
    const activeSources = [...this.searchSources].filter((source) => fadeMs <= 0 || !this.searchStoppedSources.has(source));
    const remainingFade = Math.max(0, this.searchFadeUntil - Date.now());
    const fadeDuration = fadeMs <= 0 ? 0 : activeSources.length ? fadeMs : remainingFade;
    const now = this.context?.currentTime || 0;
    const fadeAt = now + fadeDuration / 1_000;
    const fadingSources = new Set(activeSources);
    this.searchLoop = undefined;
    this.pendingSearch = undefined;
    for (const source of activeSources) {
      try {
        const gain = this.searchSourceGains.get(source);
        gain?.gain.cancelScheduledValues?.(now);
        gain?.gain.setValueAtTime?.(gain.gain.value, now);
        gain?.gain.linearRampToValueAtTime?.(0, fadeAt);
        source.stop(fadeAt);
        this.searchStoppedSources.add(source);
      } catch {
        // A source may have ended between the snapshot and stop().
      }
    }
    if (fadeDuration === 0) {
      for (const source of fadingSources) this.searchSourceGains.delete(source);
      for (const source of fadingSources) this.searchStoppedSources.delete(source);
      this.searchSources.clear();
      this.searchFadeUntil = 0;
      this.searchStartNotBefore = 0;
    } else if (activeSources.length) {
      this.searchFadeUntil = Date.now() + fadeDuration;
      this.searchStartNotBefore = Math.max(this.searchStartNotBefore, fadeAt + 0.012);
    }
    if (hadSearch) this.logger.debug(`[VoiceCue] search loop stopped, fadeMs=${fadeMs}`);
    return fadeDuration;
  }

  private startCue(
    context: AudioContext,
    kind: VoiceCueKind,
    sleepMode: boolean,
    buffer: AudioBuffer,
  ): number {
    if(this.nativeReady){this.startNativeCue(kind,clampVolume(this.settings.volume)*CUE_PROFILE[sleepMode?"sleep":"normal"][kind],"one-shot");return context.currentTime+buffer.duration+.03;}
    const source = context.createBufferSource();
    const gain = context.createGain();
    source.buffer = buffer;
    gain.gain.value = clampVolume(this.settings.volume)
      * CUE_PROFILE[sleepMode ? "sleep" : "normal"][kind];
    source.connect(gain);
    gain.connect(context.destination);
    this.activeSources.add(source);
    this.activeSourceGains.set(source, gain);
    source.addEventListener("ended", () => {
      this.activeSources.delete(source);
      this.activeSourceGains.delete(source);
      this.record("ended", { kind });
      this.notifyIdle();
    }, { once: true });
    const start = () => {
      if (!this.activeSources.has(source)) return;
      const startAt = context.currentTime + 0.012;
      source.start(startAt);
      this.record("started", { kind, gain: gain.gain.value, duration: buffer.duration });
      this.observeSignal(context, source, gain, kind);
      this.logger.debug(`[VoiceCue] playback started: ${kind}, gain=${gain.gain.value.toFixed(3)}`);
    };
    if (context.state === "suspended") {
      this.record("resume-requested", { kind });
      this.logger.debug(`[VoiceCue] ${kind} waiting for AudioContext resume`);
      void Promise.resolve(context.resume())
        .then(start)
        .catch((error) => {
          this.activeSources.delete(source);
          this.activeSourceGains.delete(source);
          this.notifyIdle();
          this.record("resume-failed", { kind, error: diagnosticError(error) });
          this.logger.error("[VoiceCue] AudioContext resume failed", error);
        });
      return context.currentTime + buffer.duration + 0.75;
    }
    start();
    return context.currentTime + 0.012 + buffer.duration;
  }

  private queueAfterPreload(context: AudioContext, kind: VoiceCueKind, sleepMode: boolean): void {
    if (this.pendingKinds.has(kind)) return;
    this.pendingKinds.add(kind);
    this.record("queued", { kind, reason: "preload-pending" });
    const generation = this.oneShotGeneration;
    this.logger.warn(`[VoiceCue] ${kind} queued until preload completes`);
    void this.preload(context)
      .catch(async () => {
        this.logger.warn(`[VoiceCue] retrying preload for queued ${kind} cue`);
        await this.preload(context);
      })
      .then(() => {
        if (generation !== this.oneShotGeneration) return;
        const buffer = this.buffers.get(kind);
        if (!buffer) throw new Error(`预载完成但缺少 ${kind} 提示音`);
        this.startCue(context, kind, sleepMode, buffer);
      })
      .catch((error) => this.logger.error(`[VoiceCue] queued ${kind} cue could not play`, error))
      .finally(() => {
        if (generation === this.oneShotGeneration) this.pendingKinds.delete(kind);
        this.notifyIdle();
      });
  }

  stop(fadeMs = 0): void {
    this.stopNativeCues();
    if (this.activeSources.size || this.pendingKinds.size) this.record("stop", { active: this.activeSources.size, pending: this.pendingKinds.size, durationMs: fadeMs });
    this.stopSearchLoop(fadeMs);
    this.oneShotGeneration += 1;
    this.pendingKinds.clear();
    const now = this.context?.currentTime || 0;
    const stopAt = now + Math.max(0, fadeMs) / 1_000;
    for (const source of this.activeSources) {
      try {
        const gain = this.activeSourceGains.get(source);
        if (fadeMs > 0 && gain) {
          gain.gain.cancelScheduledValues?.(now);
          gain.gain.setValueAtTime?.(gain.gain.value, now);
          gain.gain.linearRampToValueAtTime?.(0, stopAt);
          source.stop(stopAt);
        } else {
          source.stop();
        }
      } catch {
        // A cue may naturally end between taking the set snapshot and stop().
      }
    }
    this.activeSources.clear();
    this.activeSourceGains.clear();
    this.notifyIdle();
    this.searchSources.clear();
    this.searchSourceGains.clear();
    this.searchStoppedSources.clear();
    this.searchFadeUntil = 0;
    this.searchStartNotBefore = 0;
  }
}

export class VoiceCueEventGuard {
  private readonly seen = new Map<string, true>();

  constructor(private readonly limit = 64) {}

  claim(kind: VoiceCueKind, eventId: string): boolean {
    const key = `${kind}:${eventId}`;
    if (this.seen.has(key)) return false;
    this.seen.set(key, true);
    while (this.seen.size > this.limit) {
      const oldest = this.seen.keys().next().value as string | undefined;
      if (!oldest) break;
      this.seen.delete(oldest);
    }
    return true;
  }

  get size(): number {
    return this.seen.size;
  }
}
