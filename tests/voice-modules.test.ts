import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceCapture } from "../src/lib/voice/capture.js";
import { VoicePlayback } from "../src/lib/voice/playback.js";
import { VoiceInterruption } from "../src/lib/voice/interruption.js";

afterEach(() => vi.useRealTimers());

describe("voice module contracts", () => {
  it("does not revive reply audio cancelled while waiting for the end cue", async () => {
    let finishCue!: () => void;
    const context = { currentTime: 2, destination: {},
      createBuffer: vi.fn(() => ({ duration: 0.1, getChannelData: () => new Float32Array(1) })),
      createBufferSource: vi.fn() };
    const send = vi.fn();
    const playback = new VoicePlayback({ context: () => context as unknown as AudioContext, responseId: () => "cancelled",
      isCancelled: () => false, connected: () => true, send,
      beforePlay: () => new Promise<void>((resolve) => { finishCue = resolve; }), onComplete: vi.fn(), record: vi.fn() });
    const pending = playback.enqueue("AAA=", "pcm_s16le", 24000, "cancelled", 1);
    playback.stopPlayback();
    finishCue();
    await pending;
    expect(context.createBufferSource).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("capture merges segments, finalizes once, and clears a cancelled utterance identity", () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const onFinalize = vi.fn();
    const capture = new VoiceCapture({ sessionId: "capture", metadata: { provider: "mimo", sleepMode: false, contextRounds: 10 },
      connected: () => true, send, onSpeechStart: vi.fn(), onFinalize });
    capture.queueUtteranceSegment(new Uint8Array([1, 2]), 100);
    vi.advanceTimersByTime(300);
    capture.queueUtteranceSegment(new Uint8Array([3, 4]), 400);
    vi.advanceTimersByTime(500);
    expect(send.mock.calls.map(([message]) => [message.type, message.utteranceId, message.append])).toEqual([
      ["utterance", "capture:1", false], ["utterance", "capture:1", true], ["utterance_finalize", "capture:1", undefined],
    ]);
    expect(onFinalize).toHaveBeenCalledExactlyOnceWith("capture:1");
    capture.queueUtteranceSegment(new Uint8Array([5, 6]), 900);
    capture.clear();
    vi.advanceTimersByTime(500);
    expect(onFinalize).toHaveBeenCalledTimes(1);
    capture.queueUtteranceSegment(new Uint8Array([7, 8]), 1500);
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ utteranceId: "capture:3", append: false });
    capture.clear();
  });

  it("cancellation rejects late response output even after acknowledging it, while preserving new replies and user text", () => {
    const interruption = new VoiceInterruption();
    interruption.responseId = "old";
    expect(interruption.cancel()).toBe("old");
    expect(interruption.acknowledge("old")).toBe(true);
    expect(interruption.acknowledge("old")).toBe(false);
    expect(interruption.accepts({ kind: "status", state: "speaking", responseId: "old" })).toBe(false);
    expect(interruption.accepts({ kind: "transcript", role: "assistant", text: "late", final: true, responseId: "old" })).toBe(false);
    expect(interruption.accepts({ kind: "transcript", role: "user", text: "next", final: true, responseId: "old" })).toBe(true);
    expect(interruption.accepts({ kind: "status", state: "thinking", responseId: "new" })).toBe(true);
  });

  it("playback invalidates pending decode and only completes a new reply after its source ends", async () => {
    let resolveDecode!: (audio: AudioBuffer) => void;
    let ended!: () => void;
    let responseId: string | undefined = "old";
    const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), addEventListener: vi.fn((_event, callback) => { ended = callback; }) };
    const context = { currentTime: 2, destination: {},
      decodeAudioData: vi.fn(() => new Promise<AudioBuffer>((resolve) => { resolveDecode = resolve; })),
      createBuffer: vi.fn(() => ({ duration: 0.1, getChannelData: () => new Float32Array(1) })),
      createBufferSource: vi.fn(() => source) };
    const send = vi.fn(); const onComplete = vi.fn();
    const playback = new VoicePlayback({ context: () => context as unknown as AudioContext, responseId: () => responseId,
      isCancelled: () => false, connected: () => true, send, beforePlay: vi.fn(), onComplete, record: vi.fn() });
    const pending = playback.enqueue("AAA=", "mp3", 24000, "old");
    playback.stopPlayback();
    responseId = "new";
    playback.begin();
    resolveDecode({ duration: 0.1 } as AudioBuffer);
    await pending;
    expect(context.createBufferSource).not.toHaveBeenCalled();
    await playback.enqueue("AAA=", "pcm_s16le", 24000, "new", 1);
    playback.end("new");
    expect(onComplete).not.toHaveBeenCalled();
    context.currentTime = 3;
    ended();
    expect(send.mock.calls.map(([message]) => message.type)).toEqual(["playback_started", "playback_progress", "playback_complete"]);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith("new", true);
  });

  it("stopping pending end-of-response decoding suppresses completion and ready feedback", async () => {
    let resolveDecode!: (audio: AudioBuffer) => void;
    const context = { currentTime: 2, decodeAudioData: () => new Promise<AudioBuffer>((resolve) => { resolveDecode = resolve; }), createBufferSource: vi.fn() };
    const send = vi.fn(); const onComplete = vi.fn();
    const playback = new VoicePlayback({ context: () => context as unknown as AudioContext, responseId: () => "stopped",
      isCancelled: () => false, connected: () => true, send, beforePlay: vi.fn(), onComplete, record: vi.fn() });
    const pending = playback.enqueue("AAA=", "mp3", 24000, "stopped");
    playback.end("stopped");
    playback.stopPlayback();
    resolveDecode({ duration: 0.1 } as AudioBuffer);
    await pending;
    expect(context.createBufferSource).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });
});
