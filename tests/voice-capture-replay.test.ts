import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceCapture } from "../src/lib/voice/capture.js";

// Explicit model evidence tests segmentation only. Real model discrimination is
// measured separately in the browser with licensed speech and noise fixtures.
afterEach(() => vi.useRealTimers());
function harness() {
  const sent: Record<string, any>[] = [], starts = vi.fn();
  let now = 1000;
  const capture = new VoiceCapture({ sessionId: "evidence-segmentation", metadata: { provider: "deepseek", sleepMode: false, contextRounds: 10 }, connected: () => true,
    send: message => sent.push(message), onSpeechStart: starts, onFinalize: vi.fn() });
  const feed = (count: number, probability: number | undefined, amplitude = .04, interrupt = true) => {
    for (let i = 0; i < count; i++) {
      now += 32;
      if (vi.isFakeTimers()) vi.advanceTimersByTime(32);
      capture.push(new Float32Array(512).fill(amplitude), 16000, amplitude, interrupt, false, false, now, probability);
    }
  };
  return { sent, starts, capture, feed };
}
describe("capture with explicit local-model evidence", () => {
  it.each([44100, 48000])("sends integer millisecond segment and finalize times at %i Hz", (sampleRate) => {
    vi.useFakeTimers();
    const h = harness();
    let now = 1700000000000.375;
    for (const probability of [...Array(16).fill(.95), ...Array(60).fill(.01)]) {
      now += 1024 / sampleRate * 1000;
      h.capture.push(new Float32Array(1024).fill(.04), sampleRate, .04, false, false, false, now, probability);
    }
    expect(h.sent.filter(message => message.type === "utterance")).toHaveLength(1);
    vi.advanceTimersByTime(700);
    expect(h.sent.map(message => message.type)).toEqual(["utterance", "utterance_finalize"]);
    for (const message of h.sent) expect(Number.isSafeInteger(message.endedAt)).toBe(true);
    expect(h.sent[1].endedAt).toBe(h.sent[0].endedAt);
    h.capture.clear();
  });
  it("keeps a continuation that begins near the end of the 500 ms window in the same turn", () => {
    vi.useFakeTimers(); const h = harness();
    h.feed(8, .95); h.feed(22, .01, 0); // segment ends at 960ms
    h.feed(11, .01, 0); h.feed(6, .95); // first evidence at 1344, confirmed 1504
    expect(h.sent.filter(x => x.type === "utterance_finalize")).toHaveLength(0);
    h.feed(22, .01, 0);
    expect(h.sent.filter(x => x.type === "utterance").map(x => x.append)).toEqual([false, true]);
    vi.advanceTimersByTime(500);
    expect(h.sent.filter(x => x.type === "utterance_finalize")).toHaveLength(1); h.capture.clear();
  });
  it("identifies an utterance at onset, preserves it across continuation, and allocates the next independently", () => {
    vi.useFakeTimers(); const h = harness();
    h.feed(8, .95); const firstId = h.starts.mock.calls[0][2];
    expect(firstId).toBe("evidence-segmentation:1");
    h.feed(22, .01, 0); h.feed(6, .95); h.feed(22, .01, 0);
    expect(h.starts.mock.calls.map(call => call[2])).toEqual([firstId, firstId]);
    vi.advanceTimersByTime(500); h.feed(6, .95);
    expect(h.starts.mock.calls[2][2]).toBe("evidence-segmentation:2");
    expect(h.sent.filter(message => message.type === "utterance").map(message => message.utteranceId)).toEqual([firstId, firstId]);
    h.capture.clear();
  });
  it("does not prepend audio retained from an old capture mode", () => {
    const h = harness(); h.feed(15, .01, .33, false);
    h.feed(80, .01, 0, true); h.feed(6, .95, .04, false); h.feed(22, .01, 0, false);
    const pcm = Buffer.from(h.sent[0].audio, "base64");
    for (let offset = 0; offset < pcm.length; offset += 2) expect(Math.abs(pcm.readInt16LE(offset))).toBeLessThan(2000);
    h.capture.clear();
  });
  it("fails closed without model evidence in normal, search and interrupt modes", () => {
    for (const interrupt of [false, true]) {
      const h = harness();
      h.feed(50, undefined, .8, interrupt); h.feed(50, .01, .8, interrupt);
      expect(h.starts).not.toHaveBeenCalled(); expect(h.sent).toHaveLength(0); h.capture.clear();
    }
  });
  it("rejects a 128 ms model-positive burst then interrupts once at 192 ms", () => {
    const h = harness(); h.feed(4, .95); h.feed(1, .01);
    expect(h.starts).not.toHaveBeenCalled(); h.feed(5, .95);
    expect(h.starts).not.toHaveBeenCalled(); h.feed(1, .95);
    expect(h.starts).toHaveBeenCalledOnce(); h.feed(10, .95);
    expect(h.starts).toHaveBeenCalledOnce(); h.capture.clear();
  });
  it("retains quiet consonants and all confirmation PCM in a bounded 500 ms prefix", () => {
    const h = harness(); h.feed(30, .01, .001); h.feed(5, .95, .04);
    expect(h.starts).not.toHaveBeenCalled(); h.feed(1, .95, .04);
    h.feed(22, .01, 0);
    expect(h.sent).toHaveLength(1);
    const pcm = Buffer.from(h.sent[0].audio, "base64");
    expect(pcm.byteLength).toBe((15 + 1 + 22) * 1024);
    // Five positive onset frames survived before confirmation.
    expect(Math.abs(pcm.readInt16LE(10 * 1024) - .04 * 32767)).toBeLessThan(1); h.capture.clear();
  });
  it("uses model silence rather than loud non-speech and coalesces a timely continuation", () => {
    vi.useFakeTimers(); const h = harness(); h.feed(8, .95); h.feed(22, .01, .8);
    expect(h.sent.map(x => x.type)).toEqual(["utterance"]);
    vi.advanceTimersByTime(100); h.feed(6, .95);
    vi.advanceTimersByTime(500); expect(h.sent.filter(x => x.type === "utterance_finalize")).toHaveLength(0);
    h.feed(22, .01, 0); expect(h.sent.filter(x => x.type === "utterance").map(x => x.append)).toEqual([false, true]);
    vi.advanceTimersByTime(500); expect(h.sent.filter(x => x.type === "utterance_finalize")).toHaveLength(1); h.capture.clear();
  });
  it("clear cancels pending finalize and onset", () => {
    vi.useFakeTimers(); const h = harness(); h.feed(8, .95); h.feed(22, 0, 0); h.capture.clear();
    vi.advanceTimersByTime(1000); expect(h.sent.map(x => x.type)).toEqual(["utterance"]);
    h.feed(5, .95); expect(h.starts).toHaveBeenCalledOnce(); h.capture.clear();
  });
});
