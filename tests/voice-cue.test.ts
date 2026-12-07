import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_VOICE_CUE_SETTINGS,
  LocalVoiceCuePlayer,
  VoiceCueEventGuard,
  loadVoiceCueSettings,
  saveVoiceCueSettings,
} from "../src/lib/voice-cue.js";

function createStorage(initial?: string) {
  let value = initial ?? null;
  return {
    getItem: vi.fn(() => value),
    setItem: vi.fn((_key: string, next: string) => { value = next; }),
  };
}

describe("local voice cues", () => {
  it("releases speech after a stalled cue load and rejects its late playback", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const loading = new Promise<void>(resolve => { release = resolve; });
      const context = { currentTime: 0, decodeAudioData: vi.fn(async () => ({ duration: 0.3 })), createBufferSource: vi.fn() } as unknown as AudioContext;
      const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, (async () => {
        await loading;
        return new Response(new ArrayBuffer(8), { status: 200 });
      }) as typeof fetch);
      player.play(context, "end", false);
      const idle = player.whenIdle();
      await vi.advanceTimersByTimeAsync(2_000);
      await idle;
      expect(player.isOneShotActive()).toBe(false);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(context.createBufferSource).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("calls the browser fetch function without binding the player as its receiver", async () => {
    const receivers: unknown[] = [];
    const browserFetch = vi.fn(function (this: unknown) {
      receivers.push(this);
      if (this instanceof LocalVoiceCuePlayer) throw new TypeError("Illegal invocation");
      return Promise.resolve(new Response(new ArrayBuffer(8), { status: 200 }));
    });
    vi.stubGlobal("fetch", browserFetch);
    const context = {
      decodeAudioData: vi.fn(async () => ({ duration: 0.3 })),
    } as unknown as AudioContext;

    try {
      await new LocalVoiceCuePlayer().preload(context);
      expect(browserFetch).toHaveBeenCalledTimes(4);
      expect(receivers).not.toContainEqual(expect.any(LocalVoiceCuePlayer));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("loads safe defaults and clamps persisted volume", () => {
    expect(loadVoiceCueSettings()).toEqual(DEFAULT_VOICE_CUE_SETTINGS);
    const storage = createStorage(JSON.stringify({
      enabled: false,
      readyEnabled: true,
      endEnabled: false,
      volume: 4,
    }));
    expect(loadVoiceCueSettings(storage)).toEqual({
      enabled: false,
      readyEnabled: true,
      endEnabled: false,
      volume: 1,
      searchEnabled: true,
      searchVolume: 0.45,
    });

    saveVoiceCueSettings(storage, { ...DEFAULT_VOICE_CUE_SETTINGS, volume: -2 });
    expect(JSON.parse(storage.setItem.mock.calls[0][1]).volume).toBe(0);

    const searchStorage = createStorage(JSON.stringify({ ...DEFAULT_VOICE_CUE_SETTINGS, searchEnabled: false, searchVolume: 3 }));
    expect(loadVoiceCueSettings(searchStorage).searchEnabled).toBe(false);
    expect(loadVoiceCueSettings(searchStorage).searchVolume).toBe(1);
    saveVoiceCueSettings(searchStorage, { ...DEFAULT_VOICE_CUE_SETTINGS, searchVolume: -2 });
    expect(JSON.parse(searchStorage.setItem.mock.calls[0][1]).searchVolume).toBe(0);
  });

  it("preloads each WAV once and plays through the shared AudioContext backend", async () => {
    const fetchAudio = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    })) as unknown as typeof fetch;
    const sources: Array<{ ended?: () => void; stop: ReturnType<typeof vi.fn> }> = [];
    const context = {
      currentTime: 4,
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.3 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(() => {
        const source = {
          buffer: undefined,
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          addEventListener: vi.fn((_name: string, callback: () => void) => { source.ended = callback; }),
          ended: undefined as (() => void) | undefined,
        };
        sources.push(source);
        return source;
      }),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer({
      ...DEFAULT_VOICE_CUE_SETTINGS,
      volume: 0.5,
    }, fetchAudio);

    await player.preload(context);
    await player.preload(context);
    const endAt = player.play(context, "ready", true);

    expect(fetchAudio).toHaveBeenCalledTimes(4);
    expect(context.decodeAudioData).toHaveBeenCalledTimes(4);
    expect(context.createBufferSource).toHaveBeenCalledOnce();
    expect(context.createGain).toHaveBeenCalledOnce();
    expect((context.createGain as ReturnType<typeof vi.fn>).mock.results[0].value.gain.value).toBe(0.575);
    expect(endAt).toBeCloseTo(4.312);
    const idle = vi.fn();
    void player.whenIdle()?.then(idle);
    await Promise.resolve();
    expect(idle).not.toHaveBeenCalled();
    sources[0].ended?.();
    await Promise.resolve();
    expect(idle).toHaveBeenCalledOnce();
    expect(player.whenIdle()).toBeUndefined();
    player.stop();
    expect(sources[0].stop).not.toHaveBeenCalled();
  });

  it("fades an active one-shot before stopping it", async () => {
    const gain = { value: 0, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() };
    const source = { buffer: undefined, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn() };
    const context = {
      currentTime: 4,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.3 })),
      createGain: vi.fn(() => ({ gain, connect: vi.fn() })),
      createBufferSource: vi.fn(() => source),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(
      DEFAULT_VOICE_CUE_SETTINGS,
      vi.fn(async () => new Response(new ArrayBuffer(8), { status: 200 })) as unknown as typeof fetch,
    );

    await player.preload(context);
    player.play(context, "ready", false);
    player.stop(8);

    expect(gain.cancelScheduledValues).toHaveBeenCalledWith(4);
    expect(gain.setValueAtTime).toHaveBeenCalledWith(expect.any(Number), 4);
    expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 4.008);
    expect(source.stop).toHaveBeenCalledWith(4.008);
  });

  it("queues the first cue until preload completes without blocking the caller", async () => {
    let resolveFetch!: () => void;
    const pendingFetch = new Promise<void>((resolve) => { resolveFetch = resolve; });
    const fetchAudio = vi.fn(async () => {
      await pendingFetch;
      return new Response(new ArrayBuffer(8), { status: 200 });
    }) as unknown as typeof fetch;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const source = { buffer: undefined, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn() };
    const context = {
      currentTime: 2,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.3 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(() => source),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio, logger);

    expect(player.play(context, "end", false)).toBe(2.75);
    expect(context.createBufferSource).not.toHaveBeenCalled();
    resolveFetch();
    await vi.waitFor(() => expect(context.createBufferSource).toHaveBeenCalledOnce());
    expect(source.start).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("queued until preload"));
  });

  it("cancels a queued one-shot and releases speech waiters on interruption", async () => {
    let resolveFetch!: () => void;
    const pendingFetch = new Promise<void>((resolve) => { resolveFetch = resolve; });
    const fetchAudio = vi.fn(async () => {
      await pendingFetch;
      return new Response(new ArrayBuffer(8), { status: 200 });
    }) as unknown as typeof fetch;
    const context = {
      currentTime: 2,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.3 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio);

    player.play(context, "end", false);
    const idle = player.whenIdle();
    expect(idle).toBeInstanceOf(Promise);
    player.stop(8);
    await idle;
    expect(player.isOneShotActive()).toBe(false);
    resolveFetch();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(context.createBufferSource).not.toHaveBeenCalled();
  });

  it("reports a preload failure and retries it for the queued first cue", async () => {
    let requestCount = 0;
    const fetchAudio = vi.fn(async () => {
      requestCount += 1;
      return requestCount === 1
        ? new Response("missing", { status: 404 })
        : new Response(new ArrayBuffer(8), { status: 200 });
    }) as unknown as typeof fetch;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const context = {
      currentTime: 2,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.3 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(() => ({
        connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn(),
      })),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio, logger);

    player.play(context, "ready", false);
    await vi.waitFor(() => expect(context.createBufferSource).toHaveBeenCalledOnce());
    expect(fetchAudio).toHaveBeenCalledTimes(8);
    expect(logger.error).toHaveBeenCalledWith(
      "[VoiceCue] preload failed; the next cue will retry",
      expect.any(Error),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("retrying preload"));
  });

  it("waits for a suspended AudioContext to resume before starting a one-shot cue", async () => {
    let finishResume!: () => void;
    const resume = vi.fn(() => new Promise<void>((resolve) => { finishResume = resolve; }));
    const source = {
      buffer: undefined,
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      addEventListener: vi.fn(),
    };
    const context = {
      currentTime: 3,
      state: "suspended",
      resume,
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.3 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(() => source),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(
      DEFAULT_VOICE_CUE_SETTINGS,
      vi.fn(async () => new Response(new ArrayBuffer(8), { status: 200 })) as unknown as typeof fetch,
    );

    await player.preload(context);
    player.play(context, "ready", true);

    expect(resume).toHaveBeenCalledOnce();
    expect(source.start).not.toHaveBeenCalled();
    (context as unknown as { state: AudioContextState }).state = "running";
    finishResume();
    await vi.waitFor(() => expect(source.start).toHaveBeenCalledOnce());
  });

  it("keeps duplicate tracking bounded across many turns", () => {
    const guard = new VoiceCueEventGuard(32);
    for (let index = 0; index < 100; index += 1) {
      expect(guard.claim("ready", `reply-${index}`)).toBe(true);
      expect(guard.claim("ready", `reply-${index}`)).toBe(false);
      expect(guard.claim("end", `utterance-${index}`)).toBe(true);
      expect(guard.claim("end", `utterance-${index}`)).toBe(false);
      expect(guard.size).toBeLessThanOrEqual(32);
    }
  });

  it("starts one cached quick search loop at a 1.3 second cadence and deduplicates replays", async () => {
    vi.useFakeTimers();
    try {
      const fetchAudio = vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(8),
      })) as unknown as typeof fetch;
      const sources: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; addEventListener: ReturnType<typeof vi.fn> }> = [];
      const context = {
        currentTime: 4,
        state: "running",
        destination: {},
        decodeAudioData: vi.fn(async () => ({ duration: 0.8 })),
        createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
        createBufferSource: vi.fn(() => {
          const source = { buffer: undefined, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn() };
          sources.push(source);
          return source;
        }),
      } as unknown as AudioContext;
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const player = new LocalVoiceCuePlayer({ ...DEFAULT_VOICE_CUE_SETTINGS, searchVolume: 0.45 }, fetchAudio, logger);

      await player.preload(context);
      player.startSearchLoop(context, "op-1", "quick", false);
      player.startSearchLoop(context, "op-1", "quick", false);
      expect(context.createBufferSource).toHaveBeenCalledOnce();
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("duplicate"));

      await vi.advanceTimersByTimeAsync(1_299);
      expect(context.createBufferSource).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(context.createBufferSource).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_300);
      expect(context.createBufferSource).toHaveBeenCalledTimes(3);

      player.stopSearchLoop(0);
      expect(sources.every((source) => source.stop.mock.calls.length === 1)).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(context.createBufferSource).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replaces a quick loop with deep without overlapping sources and compensates for the quieter deep master", async () => {
    vi.useFakeTimers();
    try {
    const fetchAudio = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })) as unknown as typeof fetch;
    const gains: Array<{ value: number }> = [];
    const sources: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
    const context = {
      currentTime: 0,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 1 })),
      createGain: vi.fn(() => { const gain = { value: 0 }; gains.push(gain); return { gain, connect: vi.fn() }; }),
      createBufferSource: vi.fn(() => { const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn() }; sources.push(source); return source; }),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer({ ...DEFAULT_VOICE_CUE_SETTINGS, searchVolume: 0.45 }, fetchAudio);

    await player.preload(context);
    player.startSearchLoop(context, "op-1", "quick", false);
    player.transitionSearchLoop(context, "op-1", "deep", false);

    expect(sources[0].stop).toHaveBeenCalledOnce();
    expect((context.createBufferSource as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60);
    expect((context.createBufferSource as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
    expect(gains[1].value).toBeGreaterThan(gains[0].value);
    await vi.advanceTimersByTimeAsync(2_799);
    expect(context.createBufferSource).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(context.createBufferSource).toHaveBeenCalledTimes(3);
    player.startSearchLoop(context, "op-2", "quick", false);
    expect(sources[1].stop).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("hard-stops sources already fading during a mode transition", async () => {
    vi.useFakeTimers();
    try {
      const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn() };
      const context = { currentTime: 1, state: "running", destination: {},
        decodeAudioData: vi.fn(async () => ({ duration: 1 })),
        createGain: vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn() })),
        createBufferSource: vi.fn(() => source) } as unknown as AudioContext;
      const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, vi.fn(async () => new Response(new ArrayBuffer(8))) as typeof fetch);
      await player.preload(context);
      player.startSearchLoop(context, "op", "quick", false);
      player.transitionSearchLoop(context, "op", "deep", false);
      expect(source.stop).toHaveBeenLastCalledWith(1.06);
      expect(player.stopSearchLoop(0)).toBe(0);
      expect(source.stop).toHaveBeenLastCalledWith(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(context.createBufferSource).toHaveBeenCalledOnce();
      expect(player.isSearchLoopActive()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("cancels a queued search start when stopped before preload resolves", async () => {
    let resolveFetch!: () => void;
    const pending = new Promise<void>((resolve) => { resolveFetch = resolve; });
    const fetchAudio = vi.fn(async () => { await pending; return new Response(new ArrayBuffer(8), { status: 200 }); }) as unknown as typeof fetch;
    const context = {
      currentTime: 0,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 1 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio);

    player.startSearchLoop(context, "op-queued", "quick", false);
    player.stopSearchLoop(0);
    resolveFetch();
    await Promise.resolve();
    await Promise.resolve();

    expect(context.createBufferSource).not.toHaveBeenCalled();
  });

  it("schedules a real fade stop and starts the transitioned mode only after the fade", async () => {
    const queue = new Map<number, { callback: () => void; due: number }>();
    let nextTimer = 0;
    let clock = 0;
    const timers = {
      setTimeout: vi.fn((callback: () => void, timeoutMs: number) => {
        const id = ++nextTimer;
        queue.set(id, { callback, due: clock + timeoutMs });
        return id as unknown as ReturnType<typeof setTimeout>;
      }),
      clearTimeout: vi.fn((id: ReturnType<typeof setTimeout>) => { queue.delete(Number(id)); }),
    };
    const advance = (ms: number) => {
      clock += ms;
      for (const [id, item] of [...queue]) if (item.due <= clock) { queue.delete(id); item.callback(); }
    };
    const fetchAudio = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })) as unknown as typeof fetch;
    const gains: Array<{ value: number; cancelScheduledValues: ReturnType<typeof vi.fn>; setValueAtTime: ReturnType<typeof vi.fn>; linearRampToValueAtTime: ReturnType<typeof vi.fn> }> = [];
    const sources: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
    const context = {
      currentTime: 10,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.8 })),
      createGain: vi.fn(() => {
        const gain = { value: 0, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() };
        gains.push(gain);
        return { gain, connect: vi.fn() };
      }),
      createBufferSource: vi.fn(() => { const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn() }; sources.push(source); return source; }),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio, console, timers);

    await player.preload(context);
    player.startSearchLoop(context, "op-1", "quick", false);
    player.transitionSearchLoop(context, "op-1", "deep", false);

    expect(gains[0].cancelScheduledValues).toHaveBeenCalledWith(10);
    expect(gains[0].setValueAtTime).toHaveBeenCalledWith(expect.any(Number), 10);
    expect(gains[0].linearRampToValueAtTime).toHaveBeenCalledWith(0, 10.06);
    expect(sources[0].stop).toHaveBeenCalledWith(10.06);
    expect(context.createBufferSource).toHaveBeenCalledOnce();
    advance(59);
    expect(context.createBufferSource).toHaveBeenCalledOnce();
    advance(1);
    expect(context.createBufferSource).toHaveBeenCalledTimes(2);
  });

  it("uses the audio clock to prevent suspended-context transition overlap and stays active until ended", async () => {
    const queue = new Map<number, { callback: () => void; due: number }>();
    let nextTimer = 0;
    let clock = 0;
    const timers = {
      setTimeout: vi.fn((callback: () => void, timeoutMs: number) => { const id = ++nextTimer; queue.set(id, { callback, due: clock + timeoutMs }); return id as unknown as ReturnType<typeof setTimeout>; }),
      clearTimeout: vi.fn((id: ReturnType<typeof setTimeout>) => { queue.delete(Number(id)); }),
    };
    const advance = (ms: number) => { clock += ms; for (const [id, item] of [...queue]) if (item.due <= clock) { queue.delete(id); item.callback(); } };
    const fetchAudio = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })) as unknown as typeof fetch;
    const ended: Array<() => void> = [];
    const sources: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
    const context = {
      currentTime: 10,
      state: "running",
      resume: vi.fn(async () => undefined),
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.8 })),
      createGain: vi.fn(() => ({ gain: { value: 0, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() }, connect: vi.fn() })),
      createBufferSource: vi.fn(() => {
        const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn((_event: string, callback: () => void) => ended.push(callback)) };
        sources.push(source);
        return source;
      }),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio, console, timers);

    await player.preload(context);
    player.startSearchLoop(context, "suspended-op", "quick", false);
    (context as any).state = "suspended";
    player.transitionSearchLoop(context, "suspended-op", "deep", false);
    expect(player.isSearchLoopActive()).toBe(true);
    const oldStopAt = sources[0].stop.mock.calls[0][0] as number;
    advance(59);
    expect(sources).toHaveLength(1);
    (context as any).state = "running";
    advance(1);
    const newStartAt = sources[1].start.mock.calls[0][0] as number;
    expect(newStartAt).toBeGreaterThanOrEqual(oldStopAt + 0.012);
    expect(player.isSearchLoopActive()).toBe(true);
    player.stopSearchLoop(0);
    ended.forEach((callback) => callback());
    expect(player.isSearchLoopActive()).toBe(false);
  });

  it.each(["rejecting", "unresolved"] as const)("keeps suspended %s resume bounded across cadence opportunities", async (resumeMode) => {
    const queue = new Map<number, { callback: () => void; due: number }>();
    let nextTimer = 0;
    let clock = 0;
    const timers = {
      setTimeout: vi.fn((callback: () => void, timeoutMs: number) => {
        const id = ++nextTimer;
        queue.set(id, { callback, due: clock + timeoutMs });
        return id as unknown as ReturnType<typeof setTimeout>;
      }),
      clearTimeout: vi.fn((id: ReturnType<typeof setTimeout>) => { queue.delete(Number(id)); }),
    };
    const advance = (ms: number) => {
      clock += ms;
      for (const [id, item] of [...queue]) if (item.due <= clock) { queue.delete(id); item.callback(); }
    };
    const fetchAudio = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })) as unknown as typeof fetch;
    const resume = resumeMode === "rejecting"
      ? vi.fn(async () => { throw new Error("resume unavailable"); })
      : vi.fn(() => new Promise<void>(() => undefined));
    const sources: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
    const context = {
      currentTime: 5,
      state: "suspended",
      resume,
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.8 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(() => {
        const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn() };
        sources.push(source);
        return source;
      }),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio, console, timers);

    await player.preload(context);
    player.startSearchLoop(context, `suspended-${resumeMode}`, "quick", false);
    for (let index = 0; index < 12; index += 1) advance(1_300);

    expect(sources.length).toBeLessThanOrEqual(1);
    expect((player as any).searchSources.size).toBeLessThanOrEqual(1);
    expect(queue.size).toBeLessThanOrEqual(1);
    player.stopSearchLoop(0);
    expect((player as any).searchSources.size).toBe(0);
    expect(queue.size).toBe(0);
  });

  it("keeps an isolated fading Search source active until its real ended event", async () => {
    const timers = { setTimeout: vi.fn(() => 1 as unknown as ReturnType<typeof setTimeout>), clearTimeout: vi.fn() };
    const fetchAudio = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })) as unknown as typeof fetch;
    let ended!: () => void;
    const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn((_event: string, callback: () => void) => { ended = callback; }) };
    const context = {
      currentTime: 2,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.8 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(() => source),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio, console, timers);

    await player.preload(context);
    player.startSearchLoop(context, "fade-only", "quick", false);
    player.stopSearchLoop(60);

    expect((player as any).searchLoop).toBeUndefined();
    expect((player as any).pendingSearch).toBeUndefined();
    expect((player as any).pendingSearchStartTimer).toBeUndefined();
    expect((player as any).searchSources.size).toBe(1);
    expect(player.isSearchLoopActive()).toBe(true);
    ended();
    expect(player.isSearchLoopActive()).toBe(false);
  });

  it("retries a failed search preload once and preserves queued one-shots when search stops", async () => {
    let requestCount = 0;
    const fetchAudio = vi.fn(async () => {
      requestCount += 1;
      return requestCount <= 4
        ? new Response("missing", { status: 404 })
        : new Response(new ArrayBuffer(8), { status: 200 });
    }) as unknown as typeof fetch;
    const sources: Array<{ start: ReturnType<typeof vi.fn> }> = [];
    const context = {
      currentTime: 0,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.3 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(() => { const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn() }; sources.push(source); return source; }),
    } as unknown as AudioContext;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio, logger);

    player.play(context, "end", false);
    player.startSearchLoop(context, "retry-op", "quick", false);
    player.stopSearchLoop(0);
    await vi.waitFor(() => expect(fetchAudio).toHaveBeenCalledTimes(8));
    await vi.waitFor(() => expect(context.createBufferSource).toHaveBeenCalledOnce());

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("retrying preload"));
    expect(sources[0].start).toHaveBeenCalled();
  });

  it("retries a genuine search preload failure and starts Search without a queued Ready or End cue", async () => {
    let requestCount = 0;
    const fetchAudio = vi.fn(async () => {
      requestCount += 1;
      return requestCount <= 4
        ? new Response("missing", { status: 404 })
        : new Response(new ArrayBuffer(8), { status: 200 });
    }) as unknown as typeof fetch;
    const sources: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
    const context = {
      currentTime: 0,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 0.3 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(() => {
        const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn() };
        sources.push(source);
        return source;
      }),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio);

    player.startSearchLoop(context, "search-retry-only", "quick", false);
    await vi.waitFor(() => expect(fetchAudio).toHaveBeenCalledTimes(8));
    await vi.waitFor(() => expect(context.createBufferSource).toHaveBeenCalledOnce());

    expect(sources).toHaveLength(1);
    expect(sources[0].start).toHaveBeenCalled();
    expect(player.isSearchLoopActive()).toBe(true);
    player.stopSearchLoop(0);
  });

  it("cancels a search start while its automatic retry is pending", async () => {
    let requestCount = 0;
    let releaseRetry!: () => void;
    const retryPending = new Promise<void>((resolve) => { releaseRetry = resolve; });
    const fetchAudio = vi.fn(async () => {
      requestCount += 1;
      if (requestCount === 1) return new Response("missing", { status: 404 });
      await retryPending;
      return new Response(new ArrayBuffer(8), { status: 200 });
    }) as unknown as typeof fetch;
    const context = {
      currentTime: 0,
      state: "running",
      destination: {},
      decodeAudioData: vi.fn(async () => ({ duration: 1 })),
      createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
      createBufferSource: vi.fn(),
    } as unknown as AudioContext;
    const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio);

    player.startSearchLoop(context, "retry-cancel", "quick", false);
    await vi.waitFor(() => expect(fetchAudio).toHaveBeenCalledTimes(8));
    player.stopSearchLoop(0);
    releaseRetry();
    await Promise.resolve();
    await Promise.resolve();

    expect(context.createBufferSource).not.toHaveBeenCalled();
  });

  it("applies master/search toggles independently and applies exactly -4 dB in sleep mode", async () => {
    const fetchAudio = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })) as unknown as typeof fetch;
    const makeContext = () => {
      const gains: Array<{ value: number }> = [];
      const context = {
        currentTime: 0,
        state: "running",
        destination: {},
        decodeAudioData: vi.fn(async () => ({ duration: 1 })),
        createGain: vi.fn(() => { const gain = { value: 0 }; gains.push(gain); return { gain, connect: vi.fn() }; }),
        createBufferSource: vi.fn(() => ({ connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn() })),
      } as unknown as AudioContext;
      return { context, gains };
    };
    const disabled = makeContext();
    const disabledPlayer = new LocalVoiceCuePlayer({ ...DEFAULT_VOICE_CUE_SETTINGS, enabled: false }, fetchAudio);
    await disabledPlayer.preload(disabled.context);
    disabledPlayer.startSearchLoop(disabled.context, "disabled", "quick", false);
    expect(disabled.context.createBufferSource).not.toHaveBeenCalled();
    const searchDisabled = makeContext();
    const searchDisabledPlayer = new LocalVoiceCuePlayer({ ...DEFAULT_VOICE_CUE_SETTINGS, searchEnabled: false }, fetchAudio);
    await searchDisabledPlayer.preload(searchDisabled.context);
    searchDisabledPlayer.startSearchLoop(searchDisabled.context, "disabled-search", "quick", false);
    expect(searchDisabled.context.createBufferSource).not.toHaveBeenCalled();
    const normal = makeContext();
    const sleeping = makeContext();
    const normalPlayer = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio);
    const sleepingPlayer = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio);
    await normalPlayer.preload(normal.context);
    await sleepingPlayer.preload(sleeping.context);
    normalPlayer.startSearchLoop(normal.context, "normal", "quick", false);
    sleepingPlayer.startSearchLoop(sleeping.context, "sleep", "quick", true);
    expect(sleeping.gains[0].value / normal.gains[0].value).toBeCloseTo(10 ** (-4 / 20), 6);
  });

  it("does not retain search sources or timers across dozens of operations", async () => {
    vi.useFakeTimers();
    try {
      const fetchAudio = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })) as unknown as typeof fetch;
      const sources: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
      const ended: Array<() => void> = [];
      const context = {
        currentTime: 0,
        state: "running",
        destination: {},
        decodeAudioData: vi.fn(async () => ({ duration: 0.4 })),
        createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() })),
        createBufferSource: vi.fn(() => { const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn((_event: string, callback: () => void) => ended.push(callback)) }; sources.push(source); return source; }),
      } as unknown as AudioContext;
      const player = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, fetchAudio);
      await player.preload(context);
      for (let index = 0; index < 40; index += 1) {
        player.startSearchLoop(context, `op-${index}`, index % 2 ? "deep" : "quick", false);
        player.stopSearchLoop(60);
        ended.splice(0).forEach((callback) => callback());
        await vi.advanceTimersByTimeAsync(60);
      }
      expect((player as any).searchSources.size).toBe(0);
      expect((player as any).pendingSearch).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      expect(sources.every((source) => source.stop.mock.calls.length === 1)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
