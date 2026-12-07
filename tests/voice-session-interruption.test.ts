import { afterEach, describe, expect, it, vi } from "vitest";
import { PcmPreRoll, VoiceSession } from "../src/lib/voice-session.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function createSession() {
  vi.stubGlobal("WebSocket", { OPEN: 1 });
  const send = vi.fn();
  const onMessage = vi.fn();
  const listeners = new Map<string, Array<() => void>>();
  const voiceCues = {
    preload: vi.fn(async () => undefined),
    play: vi.fn((_context: AudioContext, kind: "ready" | "end") => kind === "ready" ? 2.35 : 2.28),
    startSearchLoop: vi.fn(),
    transitionSearchLoop: vi.fn(),
    stopSearchLoop: vi.fn(),
    stop: vi.fn(),
  };
  const session = new VoiceSession({
    url: "ws://example.test/api/voice",
    sessionId: "session-1",
    provider: "mimo",
    sleepMode: false,
    contextRounds: 50,
    onMessage,
    onLevel: vi.fn(),
    onState: vi.fn(),
    voiceCues,
  }) as any;
  session.socket = {
    readyState: 1,
    send,
    addEventListener: vi.fn((event: string, callback: () => void) => {
      listeners.set(event, [...(listeners.get(event) || []), callback]);
    }),
    close: vi.fn(),
  };
  session.context = { currentTime: 2, close: vi.fn() };
  return { send, onMessage, voiceCues, session, trigger: (event: string) => listeners.get(event)?.forEach((callback) => callback()) };
}

describe("client voice interruption", () => {
  it("pauses at candidate onset, binds its utterance target, and resumes after empty recognition", () => {
    const { session, send } = createSession();
    session.interruption.responseId = "reply"; session.assistantOutputStarted = true;
    const pause = vi.spyOn(session.playback, "pause"), resume = vi.spyOn(session.playback, "resume");
    session.capture.options.onSpeechStart(true, undefined, "u1");
    expect(pause).toHaveBeenCalledWith("reply");
    expect(session.interruption.isCancelled("reply")).toBe(false);
    expect(send).not.toHaveBeenCalled();
    session.capture.appendUtteranceSegment(new Uint8Array([1, 2]), "u1", 10);
    session.capture.finalizeUtterance("u1", 10);
    expect(send.mock.calls.map(([raw]) => JSON.parse(raw))).toEqual([
      expect.objectContaining({ type: "utterance", interruptionResponseId: "reply", utteranceId: "u1" }),
      expect.objectContaining({ type: "utterance_finalize", interruptionResponseId: "reply", utteranceId: "u1" }),
    ]);
    session.handleMessage(JSON.stringify({ type: "interruption_result", responseId: "reply", utteranceId: "u1", confirmed: false, reason: "no_speech" }));
    expect(resume).toHaveBeenCalledWith("reply");
    expect(session.interruption.responseId).toBe("reply");
    session.stop();
  });

  it("commits confirmed speech and releases playback only on server interruption", () => {
    const { session, send } = createSession();
    session.interruption.responseId = "reply"; session.assistantOutputStarted = true;
    session.capture.options.onSpeechStart(true, undefined, "u1");
    session.capture.options.onFinalize("u1");
    const stop = vi.spyOn(session.playback, "stopPlayback");
    session.handleMessage(JSON.stringify({ type: "interruption_result", responseId: "reply", utteranceId: "u1", confirmed: true, reason: "speech" }));
    expect(session.interruption.isCancelled("reply")).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(JSON.stringify({ type: "interruption_commit", responseId: "reply", utteranceId: "u1" }));
    expect(send.mock.calls.some(([raw]) => JSON.parse(raw).type === "interrupt")).toBe(false);
    session.handleMessage(JSON.stringify({ type: "interrupted", responseId: "reply" }));
    expect(stop).toHaveBeenCalledOnce(); expect(session.interruption.isCancelled("reply")).toBe(true);
    session.handleMessage(JSON.stringify({ type: "status", state: "speaking", responseId: "new" }));
    stop.mockClear(); const resume = vi.spyOn(session.playback, "resume");
    session.handleMessage(JSON.stringify({ type: "interruption_result", responseId: "reply", utteranceId: "u1", confirmed: false, reason: "recognition_failed" }));
    expect(session.interruption.responseId).toBe("new"); expect(stop).not.toHaveBeenCalled(); expect(resume).not.toHaveBeenCalled();
    session.stop();
  });

  it("can recover confirmed speech when the server cannot commit the interruption", () => {
    const { session } = createSession();
    session.interruption.responseId = "reply"; session.assistantOutputStarted = true;
    session.capture.options.onSpeechStart(true, undefined, "u1"); session.capture.options.onFinalize("u1");
    session.handleMessage(JSON.stringify({ type: "interruption_result", responseId: "reply", utteranceId: "u1", confirmed: true, reason: "speech" }));
    const resume = vi.spyOn(session.playback, "resume");
    session.handleMessage(JSON.stringify({ type: "interruption_result", responseId: "reply", utteranceId: "u1", confirmed: false, reason: "recognition_failed" }));
    expect(resume).toHaveBeenCalledWith("reply"); expect(session.interruption.isCancelled("reply")).toBe(false); session.stop();
  });

  it("waits while speaking and abandons a finalized candidate after ten seconds", () => {
    vi.useFakeTimers();
    const { session, send } = createSession();
    session.interruption.responseId = "reply"; session.assistantOutputStarted = true;
    const resume = vi.spyOn(session.playback, "resume");
    session.capture.options.onSpeechStart(true, undefined, "u1");
    vi.advanceTimersByTime(15000); expect(resume).not.toHaveBeenCalled();
    session.capture.options.onFinalize("u1"); vi.advanceTimersByTime(10000);
    expect(resume).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(JSON.stringify({ type: "interruption_abandon", responseId: "reply", utteranceId: "u1" }));
    session.handleMessage(JSON.stringify({ type: "interruption_result", responseId: "reply", utteranceId: "u1", confirmed: true, reason: "speech" }));
    expect(session.interruption.isCancelled("reply")).toBe(false);
    session.stop();
  });

  it("does not resume while a second utterance for the same reply is still being recognized", () => {
    const { session } = createSession();
    session.interruption.responseId = "reply"; session.assistantOutputStarted = true;
    session.capture.options.onSpeechStart(true, undefined, "u1"); session.capture.options.onFinalize("u1");
    session.capture.options.onSpeechStart(true, undefined, "u2"); session.capture.options.onFinalize("u2");
    const resume = vi.spyOn(session.playback, "resume");
    session.handleMessage(JSON.stringify({ type: "interruption_result", responseId: "reply", utteranceId: "u1", confirmed: false, reason: "no_speech" }));
    expect(resume).not.toHaveBeenCalled();
    session.handleMessage(JSON.stringify({ type: "interruption_result", responseId: "reply", utteranceId: "u2", confirmed: false, reason: "recognition_failed" }));
    expect(resume).toHaveBeenCalledOnce(); session.stop();
  });

  it("discards a paused answer when a new response starts before its decision and blocks late audio", () => {
    const { session } = createSession();
    vi.useFakeTimers();
    session.interruption.responseId = "reply"; session.assistantOutputStarted = true;
    session.capture.options.onSpeechStart(true, undefined, "u1"); session.capture.options.onFinalize("u1");
    const stop = vi.spyOn(session.playback, "stopPlayback"), resume = vi.spyOn(session.playback, "resume");
    session.handleMessage(JSON.stringify({ type: "status", state: "speaking", responseId: "new" }));
    expect(stop).toHaveBeenCalledOnce(); expect(session.interruption.isCancelled("reply")).toBe(true);
    const enqueue = vi.spyOn(session.playback, "enqueue");
    session.handleMessage(JSON.stringify({ type: "audio", responseId: "reply", audio: "AAA=" }));
    session.handleMessage(JSON.stringify({ type: "interruption_result", responseId: "reply", utteranceId: "u1", confirmed: false, reason: "no_speech" }));
    vi.advanceTimersByTime(11000);
    expect(enqueue).not.toHaveBeenCalled(); expect(resume).not.toHaveBeenCalled(); expect(session.interruption.responseId).toBe("new");
    session.stop();
  });

  it("clears candidate timers on hangup without reviving paused playback", () => {
    vi.useFakeTimers(); const { session, send } = createSession();
    session.interruption.responseId = "reply"; session.assistantOutputStarted = true;
    session.capture.options.onSpeechStart(true, undefined, "u1"); session.capture.options.onFinalize("u1");
    const resume = vi.spyOn(session.playback, "resume");
    session.stop(); send.mockClear(); vi.advanceTimersByTime(11000);
    expect(resume).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  });

  it("does not recover a paused answer after a socket error", () => {
    vi.useFakeTimers(); const { session } = createSession();
    session.interruption.responseId = "reply"; session.assistantOutputStarted = true;
    session.capture.options.onSpeechStart(true, undefined, "u1"); session.capture.options.onFinalize("u1");
    const resume = vi.spyOn(session.playback, "resume");
    session.handleSocketError(); vi.advanceTimersByTime(11000);
    expect(resume).not.toHaveBeenCalled(); session.stop();
  });

  it("pauses search during user speech and resumes only an operation still searching", () => {
    const { session, voiceCues } = createSession();
    const status = (stage: string) => session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage, searchOperationId: "search-1" }));
    status("search_quick");
    session.capture.options.onSpeechStart(false);
    voiceCues.transitionSearchLoop.mockClear();
    status("search_deep");
    expect(voiceCues.transitionSearchLoop).not.toHaveBeenCalled();
    session.capture.options.onFinalize("utterance-1");
    expect(voiceCues.startSearchLoop).toHaveBeenLastCalledWith(session.context, "search-1", "deep", false);
    session.capture.options.onSpeechStart(false);
    status("search_complete");
    voiceCues.startSearchLoop.mockClear();
    session.capture.options.onFinalize("utterance-2");
    expect(voiceCues.startSearchLoop).not.toHaveBeenCalled();
  });
  it("ignores cancelled response status, audio and text after the server acknowledgement", () => {
    const { session, onMessage, voiceCues } = createSession();
    session.interruption.responseId = "cancelled";
    session.interruptCurrentResponse();
    session.handleMessage(JSON.stringify({ type: "interrupted", responseId: "cancelled", spokenPrefix: "已说" }));
    expect(onMessage).toHaveBeenCalledWith({ kind: "interrupted", responseId: "cancelled", spokenPrefix: "已说" });
    onMessage.mockClear();
    voiceCues.startSearchLoop.mockClear();
    for (const payload of [
      { type: "status", state: "speaking", stage: "search_quick", searchOperationId: "stale-search" },
      { type: "transcript", role: "assistant", text: "late text", final: true },
      { type: "audio", audio: "AAA=", format: "pcm_s16le", sampleRate: 24000 },
    ]) session.handleMessage(JSON.stringify({ ...payload, responseId: "cancelled" }));
    expect(onMessage).not.toHaveBeenCalled();
    expect(voiceCues.startSearchLoop).not.toHaveBeenCalled();
    expect(session.interruption.responseId).toBeUndefined();
    expect(session.assistantOutputStarted).toBe(false);
  });

  it("requests a server-generated greeting when a real call connects", () => {
    const { send, session } = createSession();
    session.requestGreeting();

    expect(JSON.parse(send.mock.calls[0][0])).toEqual({
      type: "greeting",
      sessionId: "session-1",
      provider: "mimo",
      sleepMode: false,
      contextRounds: 50,
    });
  });

  it("keeps the beginning of speech that occurs before the sustained-voice gate opens", () => {
    const preRoll = new PcmPreRoll(3);
    preRoll.remember(new Uint8Array([1]));
    preRoll.remember(new Uint8Array([2]));
    preRoll.remember(new Uint8Array([3]));
    preRoll.remember(new Uint8Array([4]));

    expect(preRoll.take().map((chunk) => [...chunk])).toEqual([[2], [3], [4]]);
    expect(preRoll.take()).toEqual([]);
  });

  it("stops current and queued audio before notifying the server", () => {
    const { send, session } = createSession();
    const first = { stop: vi.fn() };
    const second = { stop: vi.fn() };
    session.playback.activeSources.add(first);
    session.playback.activeSources.add(second);
    session.interruption.responseId = "reply-1";
    session.playback.responseEndedId = "reply-1";
    session.processing = true;
    session.playback.playhead = 8;

    session.interruptCurrentResponse();

    expect(first.stop).toHaveBeenCalledOnce();
    expect(second.stop).toHaveBeenCalledOnce();
    expect(session.playback.playhead).toBe(2);
    expect(session.processing).toBe(false);
    expect(send).toHaveBeenCalledWith(JSON.stringify({
      type: "interrupt",
      responseId: "reply-1",
    }));
  });

  it("still forwards the server interruption after the local interrupter cleared the active response", () => {
    const { onMessage, session } = createSession();
    session.interruption.responseId = "reply-1";

    session.interruptCurrentResponse();
    session.handleMessage(JSON.stringify({ type: "interrupted", responseId: "reply-1" }));

    expect(onMessage).toHaveBeenCalledWith({ kind: "interrupted", responseId: "reply-1" });
  });

  it("does not stop a newer reply when an older interruption acknowledgement arrives late", () => {
    const { onMessage, session, voiceCues } = createSession();
    const currentSource = { stop: vi.fn() };
    session.interruption.responseId = "reply-1";
    session.interruption.cancel();
    session.interruption.responseId = "reply-2";
    session.playback.responseEndedId = "reply-2";
    session.processing = true;
    session.playback.activeSources.add(currentSource);

    session.handleMessage(JSON.stringify({ type: "interrupted", responseId: "reply-1" }));

    expect(currentSource.stop).not.toHaveBeenCalled();
    expect(voiceCues.stopSearchLoop).not.toHaveBeenCalled();
    expect(session.interruption.responseId).toBe("reply-2");
    expect(onMessage).toHaveBeenCalledWith({ kind: "interrupted", responseId: "reply-1" });
  });

  it("acknowledges completion only after every queued audio source has ended", () => {
    const { send, voiceCues, session } = createSession();
    session.interruption.responseId = "reply-1";
    session.playback.responseEndedId = "reply-1";
    session.processing = true;
    session.playback.playbackReportedResponseId = "reply-1";
    session.playback.playhead = 2;
    const source = { stop: vi.fn() };
    session.playback.activeSources.add(source);

    session.playback.completePlaybackIfReady();
    expect(send).not.toHaveBeenCalled();

    session.playback.activeSources.delete(source);
    session.playback.completePlaybackIfReady();
    expect(send).toHaveBeenCalledWith(JSON.stringify({
      type: "playback_complete",
      responseId: "reply-1",
    }));
    expect(voiceCues.play).toHaveBeenCalledOnce();
    expect(voiceCues.play).toHaveBeenCalledWith(session.context, "ready", false);
    expect(session.cuePlaybackUntil).toBe(2.35);
    session.handleMessage(JSON.stringify({ type: "status", state: "listening" }));
    expect(voiceCues.play).toHaveBeenCalledOnce();
  });

  it("waits for pending audio decoding and natural source end, but not server listening", async () => {
    const { send, voiceCues, session } = createSession();
    let resolveDecode!: (buffer: unknown) => void;
    const decodeAudioData = vi.fn(() => new Promise((resolve) => { resolveDecode = resolve; }));
    let ended!: () => void;
    const source = {
      buffer: undefined,
      connect: vi.fn(),
      start: vi.fn(),
      addEventListener: vi.fn((_event: string, callback: () => void) => { ended = callback; }),
    };
    session.context = {
      currentTime: 2,
      destination: {},
      decodeAudioData,
      createBufferSource: vi.fn(() => source),
    };
    session.interruption.responseId = "reply-1";

    session.handleMessage(JSON.stringify({
      type: "audio",
      responseId: "reply-1",
      audio: "AAA=",
      format: "mp3",
      sampleRate: 24_000,
    }));
    session.handleMessage(JSON.stringify({ type: "response_end", responseId: "reply-1" }));

    expect(voiceCues.play).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    resolveDecode({ duration: 0.1 });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(voiceCues.play).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(JSON.stringify({
      type: "playback_complete",
      responseId: "reply-1",
    }));

    session.context.currentTime = 3;
    ended();
    expect(send).toHaveBeenCalledWith(JSON.stringify({
      type: "playback_complete",
      responseId: "reply-1",
    }));
    expect(voiceCues.play).toHaveBeenCalledWith(session.context, "ready", false);
  });

  it("does not play the turn-ready cue when the user interrupts", () => {
    const { voiceCues, session } = createSession();
    session.interruption.responseId = "reply-1";

    session.interruptCurrentResponse();

    expect(voiceCues.play).not.toHaveBeenCalled();
  });

  it("invalidates audio that is still decoding when the user interrupts", async () => {
    const { voiceCues, session } = createSession();
    let resolveDecode!: (buffer: unknown) => void;
    const decodeAudioData = vi.fn(() => new Promise((resolve) => { resolveDecode = resolve; }));
    session.context = {
      currentTime: 2,
      destination: {},
      decodeAudioData,
      createBufferSource: vi.fn(),
    };
    session.interruption.responseId = "reply-1";
    session.handleMessage(JSON.stringify({
      type: "audio",
      responseId: "reply-1",
      audio: "AAA=",
      format: "mp3",
      sampleRate: 24_000,
    }));

    session.interruptCurrentResponse();
    resolveDecode({ duration: 0.1 });
    await Promise.resolve();
    await Promise.resolve();

    expect(session.context.createBufferSource).not.toHaveBeenCalled();
    expect(voiceCues.play).not.toHaveBeenCalled();
  });

  it("uses one utterance id while appending speech fragments before finalization", () => {
    const { send, voiceCues, session } = createSession();

    session.capture.appendUtteranceSegment(new Uint8Array([1, 2]), "utterance-1", 1_000);
    session.capture.appendUtteranceSegment(new Uint8Array([3, 4]), "utterance-1", 1_900);
    session.capture.finalizeUtterance("utterance-1", 1_900);

    expect(send.mock.calls.map(([payload]) => JSON.parse(payload))).toEqual([
      expect.objectContaining({ type: "utterance", utteranceId: "utterance-1", append: false, finalize: false }),
      expect.objectContaining({ type: "utterance", utteranceId: "utterance-1", append: true, finalize: false }),
      expect.objectContaining({ type: "utterance_finalize", utteranceId: "utterance-1", endedAt: 1_900 }),
    ]);
    expect(voiceCues.play).toHaveBeenCalledWith(session.context, "end", false);
    expect(send.mock.invocationCallOrder[2]).toBeLessThan(voiceCues.play.mock.invocationCallOrder[0]);
    expect(session.processing).toBe(true);
  });

  it("deduplicates repeated cue events", () => {
    const { voiceCues, session } = createSession();

    session.playCueOnce("ready", "reply-1");
    session.playCueOnce("ready", "reply-1");
    session.playCueOnce("end", "utterance-1");
    session.playCueOnce("end", "utterance-1");

    expect(voiceCues.play.mock.calls.map((call) => call[1])).toEqual(["ready", "end"]);
  });

  it("reports the first actual playback once per response", async () => {
    const { send, session } = createSession();
    const createBuffer = vi.fn(() => ({
      duration: 0.1,
      getChannelData: () => new Float32Array(2),
    }));
    const source = {
      buffer: undefined,
      connect: vi.fn(),
      start: vi.fn(),
      addEventListener: vi.fn(),
    };
    session.context = {
      currentTime: 2,
      sampleRate: 48_000,
      destination: {},
      createBuffer,
      createBufferSource: vi.fn(() => source),
    };
    session.interruption.responseId = "reply-1";

    await session.playback.playAudio("AAA=", "pcm_s16le", 24_000);
    await session.playback.playAudio("AAA=", "pcm_s16le", 24_000);

    expect(send.mock.calls.filter(([payload]) => payload.includes("playback_started"))).toEqual([
      [JSON.stringify({ type: "playback_started", responseId: "reply-1" })],
    ]);
    expect(createBuffer.mock.calls.map((call) => call.slice(0, 3))).toEqual([
      [1, 1, 48_000],
      [1, 2, 48_000],
    ]);
  });

  it("reports a completed audio chunk before an interruption", async () => {
    const { send, session } = createSession();
    let ended!: () => void;
    const source = {
      buffer: undefined,
      connect: vi.fn(),
      start: vi.fn(),
      addEventListener: vi.fn((_event: string, callback: () => void) => { ended = callback; }),
    };
    session.context = {
      currentTime: 2,
      destination: {},
      createBuffer: vi.fn(() => ({
        duration: 0.1,
        getChannelData: () => new Float32Array(1),
      })),
      createBufferSource: vi.fn(() => source),
    };
    session.interruption.responseId = "reply-progress";

    await session.playback.playAudio("AAA=", "pcm_s16le", 24_000, "reply-progress", 0, 7);
    ended();
    session.interruptCurrentResponse();

    expect(send.mock.calls.filter(([payload]) => payload.includes("playback_progress"))).toEqual([
      [JSON.stringify({ type: "playback_progress", responseId: "reply-progress", sequence: 7 })],
    ]);
  });

  it("reports the played byte estimate for an in-flight PCM chunk on interruption", async () => {
    const { send, session } = createSession();
    const source = {
      buffer: undefined,
      connect: vi.fn(),
      start: vi.fn(),
      addEventListener: vi.fn(),
    };
    session.context = {
      currentTime: 2,
      destination: {},
      createBuffer: vi.fn(() => ({
        duration: 0.1,
        getChannelData: () => new Float32Array(1),
      })),
      createBufferSource: vi.fn(() => source),
    };
    session.interruption.responseId = "reply-in-flight";

    await session.playback.playAudio("AAA=", "pcm_s16le", 24_000, "reply-in-flight", 0, 8);
    session.context.currentTime = 2.07;
    session.interruptCurrentResponse();

    expect(send.mock.calls.filter(([payload]) => payload.includes("playback_progress"))).toEqual([
      [JSON.stringify({ type: "playback_progress", responseId: "reply-in-flight", sequence: 8, playedBytes: 1 })],
    ]);
  });

  it("waits for the submitted-utterance cue before starting assistant audio", async () => {
    const { voiceCues, session } = createSession();
    const source = {
      buffer: undefined,
      connect: vi.fn(),
      start: vi.fn(),
      addEventListener: vi.fn(),
    };
    session.context = {
      currentTime: 2,
      destination: {},
      createBuffer: vi.fn(() => ({
        duration: 0.1,
        getChannelData: () => new Float32Array(1),
      })),
      createBufferSource: vi.fn(() => source),
    };
    session.interruption.responseId = "reply-2";
    session.cuePlaybackUntil = 2.2;
    let finishCue!: () => void;
    (voiceCues as any).whenIdle = () => new Promise<void>((resolve) => { finishCue = resolve; });
    const playing = session.playback.playAudio("AAA=", "pcm_s16le", 24_000);
    await Promise.resolve();
    expect(source.start).not.toHaveBeenCalled();
    finishCue();
    await playing;
    expect(voiceCues.stop).not.toHaveBeenCalled();
    expect(source.start).toHaveBeenCalledOnce();
  });

  it("drives search cues from real voice search phases and stops at generation", () => {
    const { voiceCues, session } = createSession();

    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_plan", responseId: "reply-search", searchOperationId: "search-1" }));
    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_quick", searchOperationId: "search-1" }));
    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_read", searchOperationId: "search-1" }));
    expect(session.processing).toBe(true);
    expect(session.interruption.responseId).toBe("reply-search");
    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_complete", responseId: "reply-1", searchOperationId: "search-1" }));

    expect(voiceCues.startSearchLoop).toHaveBeenCalledWith(session.context, "search-1", "quick", false);
    expect(voiceCues.transitionSearchLoop).toHaveBeenCalledWith(session.context, "search-1", "deep", false);
    expect(voiceCues.stopSearchLoop).toHaveBeenCalledWith(0);
  });

  it("does not start search feedback without an operation id and stops it on assistant audio", async () => {
    const { voiceCues, session } = createSession();
    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_plan" }));
    expect(voiceCues.startSearchLoop).not.toHaveBeenCalled();

    session.interruption.responseId = "reply-1";
    session.context = {
      currentTime: 2,
      destination: {},
      createBuffer: vi.fn(() => ({ duration: 0.1, getChannelData: () => new Float32Array(1) })),
      createBufferSource: vi.fn(() => ({ connect: vi.fn(), start: vi.fn(), addEventListener: vi.fn() })),
    };
    await session.playback.playAudio("AAA=", "pcm_s16le", 24_000);
    expect(voiceCues.stopSearchLoop).toHaveBeenCalledWith(60);
  });

  it("stops search feedback before interrupting a response", () => {
    const { voiceCues, session } = createSession();
    session.interruption.responseId = "reply-1";
    session.interruptCurrentResponse();
    expect(voiceCues.stopSearchLoop).toHaveBeenCalledWith(60);
  });

  it.each(["generate", "tts", "playback"] as const)("keeps search feedback through unrelated %s preparation", (stage) => {
    const { voiceCues, session } = createSession();
    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_plan", searchOperationId: "search-stop" }));
    voiceCues.stopSearchLoop.mockClear();
    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage, responseId: "reply-stop" }));
    expect(voiceCues.stopSearchLoop).not.toHaveBeenCalled();
  });

  it.each([
    ["listening", { type: "status", state: "listening" }],
    ["response_end", { type: "response_end", responseId: "reply-stop" }],
    ["interrupted", { type: "interrupted", responseId: "reply-stop" }],
    ["error", { type: "error", message: "failed" }],
  ] as const)("stops search feedback at %s", (_name, payload) => {
    const { voiceCues, session } = createSession();
    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_plan", responseId: "reply-stop", searchOperationId: "search-stop" }));
    voiceCues.stopSearchLoop.mockClear();
    session.handleMessage(JSON.stringify(payload));
    expect(voiceCues.stopSearchLoop).toHaveBeenCalledWith(60);
  });

  it("stops search feedback on socket error/close and explicit session stop", () => {
    const harness = createSession();
    harness.session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_plan", searchOperationId: "search-socket" }));
    harness.voiceCues.stopSearchLoop.mockClear();
    (harness.session as any).handleSocketError();
    expect(harness.voiceCues.stopSearchLoop).toHaveBeenCalledWith(0);
    harness.voiceCues.stopSearchLoop.mockClear();
    (harness.session as any).handleSocketClose();
    expect(harness.voiceCues.stopSearchLoop).toHaveBeenCalledWith(0);
    harness.voiceCues.stopSearchLoop.mockClear();
    harness.session.stop();
    expect(harness.voiceCues.stopSearchLoop).not.toHaveBeenCalled(); // Already closed: cleanup is idempotent.
  });

  it("stops a real search cue before assistant audio starts", async () => {
    const { voiceCues, session } = createSession();
    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_plan", searchOperationId: "search-audio" }));
    voiceCues.stopSearchLoop.mockClear();
    const source = { connect: vi.fn(), start: vi.fn(), addEventListener: vi.fn() };
    session.context = {
      currentTime: 2,
      destination: {},
      createBuffer: vi.fn(() => ({ duration: 0.1, getChannelData: () => new Float32Array(1) })),
      createBufferSource: vi.fn(() => source),
    };
    session.interruption.responseId = "reply-audio";
    session.handleMessage(JSON.stringify({ type: "audio", responseId: "reply-audio", audio: "AAA=", format: "pcm_s16le", sampleRate: 24_000 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(voiceCues.stop).not.toHaveBeenCalled();
    expect(voiceCues.stopSearchLoop).toHaveBeenCalledWith(0);
    expect(voiceCues.stopSearchLoop.mock.invocationCallOrder[0]).toBeLessThan(source.start.mock.invocationCallOrder[0]);
  });

  it("does not let an old search completion or response end stop the current search", () => {
    const { voiceCues, session } = createSession();
    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_plan", responseId: "current", searchOperationId: "current-search" }));
    voiceCues.stopSearchLoop.mockClear();
    session.handleMessage(JSON.stringify({ type: "status", state: "thinking", stage: "search_complete", responseId: "old", searchOperationId: "old-search" }));
    session.handleMessage(JSON.stringify({ type: "response_end", responseId: "old" }));
    expect(voiceCues.stopSearchLoop).not.toHaveBeenCalled();
    expect(session.interruption.responseId).toBe("current");
  });
});
