import { describe, expect, it, vi } from "vitest";
import { VoicePlayback } from "../src/lib/voice/playback.js";

function harness(beforePlay: () => void | Promise<void> = () => undefined) {
  const sources: any[] = [];
  const context = {
    currentTime: 0, sampleRate: 16000, destination: {},
    createBuffer: (_channels: number, length: number, rate: number) => ({ duration: length / rate, getChannelData: () => new Float32Array(length) }),
    createBufferSource: () => {
      const source: any = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(() => source.ended?.()), addEventListener: (_name: string, callback: () => void) => { source.ended = callback; } };
      sources.push(source); return source;
    },
  };
  const send = vi.fn(), complete = vi.fn();
  const playback = new VoicePlayback({ context: () => context as any, responseId: () => "reply", isCancelled: () => false, connected: () => true, send, beforePlay, onComplete: complete, record: vi.fn() });
  const chunk = () => Buffer.alloc(32000).toString("base64");
  return { playback, context, sources, send, complete, chunk };
}

describe("recoverable playback pause", () => {
  it("retains the unplayed offset and incoming chunk order without receipts while paused", async () => {
    const h = harness();
    await h.playback.enqueue(h.chunk(), "pcm_s16le", 16000, "reply", 0);
    await h.playback.enqueue(h.chunk(), "pcm_s16le", 16000, "reply", 1);
    h.context.currentTime = .515;
    h.playback.pause("reply");
    h.playback.end("reply");
    await h.playback.enqueue(h.chunk(), "pcm_s16le", 16000, "reply", 2);
    expect(h.sources).toHaveLength(2);
    expect(h.send.mock.calls.filter(([message]) => message.type !== "playback_started")).toEqual([]);
    expect(h.complete).not.toHaveBeenCalled();
    h.context.currentTime = 4;
    h.playback.resume("reply");
    expect(h.sources).toHaveLength(5);
    expect(h.sources.slice(2).map(source => source.start.mock.calls[0][1])).toEqual([.5, 0, 0]);
    expect(h.sources.slice(2).map(source => source.start.mock.calls[0][0])).toEqual([4.015, 4.515, 5.515]);
    h.context.currentTime = 7;
    h.sources.slice(2).forEach(source => source.ended());
    expect(h.send.mock.calls.filter(([message]) => message.type === "playback_progress").map(([message]) => message.sequence)).toEqual([0, 1, 2]);
    expect(h.complete).toHaveBeenCalledOnce();
  });

  it("discards paused and decoding chunks on stop and cannot resume them later", async () => {
    const h = harness();
    await h.playback.enqueue(h.chunk(), "pcm_s16le", 16000, "reply", 0);
    h.playback.pause("reply");
    await h.playback.enqueue(h.chunk(), "pcm_s16le", 16000, "reply", 1);
    h.playback.stopPlayback(); h.playback.resume("reply");
    expect(h.sources).toHaveLength(1);
    expect(h.complete).not.toHaveBeenCalled();
  });

  it("reports only the portion actually heard before pause when cancellation is confirmed", async () => {
    const h = harness();
    await h.playback.enqueue(h.chunk(), "pcm_s16le", 16000, "reply", 0);
    await h.playback.enqueue(h.chunk(), "pcm_s16le", 16000, "reply", 1);
    h.context.currentTime = .515; h.playback.pause("reply");
    h.context.currentTime = 20; h.playback.reportInFlightPlaybackProgress("reply");
    expect(h.send).toHaveBeenLastCalledWith({ type: "playback_progress", responseId: "reply", sequence: 0, playedBytes: 16000 });
    h.playback.resume("reply"); h.context.currentTime = 24;
    h.sources[2].ended();
    expect(h.send).toHaveBeenLastCalledWith({ type: "playback_progress", responseId: "reply", sequence: 0 });
  });

  it("preserves decode order and rejects audio completing after stop", async () => {
    const h = harness();
    let resolve!: (buffer: any) => void;
    const decode = vi.fn(() => new Promise<any>(done => { resolve = done; }));
    (h.context as any).decodeAudioData = decode;
    const first = h.playback.enqueue("AAA=", "mp3", 16000, "reply", 0);
    const second = h.playback.enqueue(h.chunk(), "pcm_s16le", 16000, "reply", 1);
    h.playback.pause("reply");
    expect(h.sources).toHaveLength(0);
    resolve({ duration: 1 }); await first; await second;
    h.playback.resume("reply");
    expect(h.sources).toHaveLength(2);
    expect(h.sources.map(source => source.start.mock.calls[0][0])).toEqual([.015, 1.015]);
    const late = h.playback.enqueue("AAA=", "mp3", 16000, "reply", 2);
    h.playback.stopPlayback(); resolve({ duration: 1 }); await late;
    expect(h.sources).toHaveLength(2);
  });

  it("waits for the utterance cue before recovery and keeps a newer candidate paused", async () => {
    let waiting: Promise<void> | undefined, release!: () => void;
    const h = harness(() => waiting);
    await h.playback.enqueue(h.chunk(), "pcm_s16le", 16000, "reply", 0);
    h.playback.pause("reply");
    waiting = new Promise<void>(done => { release = done; });
    h.playback.resume("reply");
    expect(h.sources).toHaveLength(1);
    h.playback.pause("reply"); release(); await Promise.resolve();
    expect(h.sources).toHaveLength(1);
    waiting = undefined; h.playback.resume("reply");
    expect(h.sources).toHaveLength(2);
  });
});
