import { describe, expect, it, vi } from "vitest";
import { streamLiveKitVoiceReply } from "../server/voice/livekit-reply.js";
import { streamVoiceReply } from "../server/voice/reply-stream.js";

type Input = Parameters<typeof streamVoiceReply>[0];
async function* deltas(...values: string[]) { yield* values; }
const pcm = Buffer.from([0, 0, 1, 0, 255, 127, 0, 128]);
const input = (text: string): Input => ({ deltas: deltas(text), synthesize: () => pcm, onAudio: () => undefined });

describe("real LiveKit reply adapter (no providers)", () => {
  it("keeps business text, PCM bytes, segments and source offsets exactly", async () => {
    const text = "<action>点头。</action><voice>轻声</voice>**你好**。接着说。";
    const oldAudio: unknown[] = [];
    const sdkAudio: unknown[] = [];
    const oldTts: unknown[] = [];
    const sdkTts: unknown[] = [];
    const compareAudio = ({readyAtMs, synthesisWaitMs, ...content}: Parameters<Input["onAudio"]>[0]) => {
      expect(Number.isSafeInteger(readyAtMs)).toBe(true);
      expect(synthesisWaitMs).toBeGreaterThanOrEqual(0);
      return content;
    };
    const legacy = await streamVoiceReply({ ...input(text), synthesize: (text, _signal, context) => { oldTts.push({ text, context }); return pcm; }, onAudio: chunk => { oldAudio.push(compareAudio(chunk)); } });
    const actual = await streamLiveKitVoiceReply({ ...input(text), synthesize: (text, _signal, context) => { sdkTts.push({ text, context }); return pcm; }, onAudio: chunk => { sdkAudio.push(compareAudio(chunk)); } });
    expect(actual).toEqual(legacy);
    expect(sdkAudio).toEqual(oldAudio);
    expect(sdkTts).toEqual(oldTts);
    expect(sdkAudio.length).toBeGreaterThan(0);
  }, 15_000);
  it("delivers audio before model EOF and awaits the consumer", async () => {
    let release!: () => void;
    let heard!: () => void;
    const audio = new Promise<void>(resolve => { heard = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let eof = false;
    let delivered = 0;
    const run = streamLiveKitVoiceReply({ ...input(""),
      deltas: (async function* () { yield "你好。"; await gate; eof = true; yield "再见。"; })(),
      onAudio: async () => { if (delivered++ === 0) { expect(eof).toBe(false); heard(); } },
    });
    await audio;
    release();
    await expect(run).resolves.toMatchObject({ segments: 2 });
  }, 15_000);
  it("backpressures original TTS chunks until the app accepts each SDK frame", async () => {
    let accept!: () => void;
    let heard!: () => void;
    const first = new Promise<void>(resolve => { heard = resolve; });
    const gate = new Promise<void>(resolve => { accept = resolve; });
    let requested = 0;
    const received: Buffer[] = [];
    const run = streamLiveKitVoiceReply({ ...input("你好。"),
      synthesize: async function* () { requested++; yield pcm; requested++; yield pcm; },
      onAudio: async chunk => { received.push(chunk.audio); if (received.length === 1) { heard(); await gate; } },
    });
    await first;
    expect(requested).toBe(1);
    expect(received).toHaveLength(1);
    accept();
    await run;
    expect(received).toEqual([pcm, pcm]);
  }, 15_000);
  it("keeps a reply alive while the device pauses playback beyond the SDK idle window", async () => {
    let accept!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { accept = resolve; });
    const first = new Promise<void>(resolve => { entered = resolve; });
    const received: Buffer[] = [];
    let failure: unknown;
    const run = streamLiveKitVoiceReply({ ...input("你好。"),
      synthesize: async function* () { yield pcm; yield pcm; },
      onAudio: async chunk => {
        received.push(chunk.audio);
        if (received.length === 1) { entered(); await gate; }
      },
    });
    void run.catch(error => { failure = error; });
    await first;
    try {
      await new Promise(resolve => setTimeout(resolve, 11_000));
      expect(failure).toBeUndefined();
      expect(received).toHaveLength(1);
    } finally { accept(); }
    await expect(run).resolves.toMatchObject({ segments: 1 });
    expect(received).toEqual([pcm, pcm]);
  }, 20_000);
  it("still times out a real TTS producer stall instead of waiting indefinitely", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const run = streamLiveKitVoiceReply({ ...input("你好。"),
      synthesize: async function* () { yield pcm; await gate; yield pcm; },
    });
    try { await expect(run).rejects.toThrow("语音合成连续 10 秒未返回新内容"); }
    finally { release(); }
  }, 18_000);
  it("times out stalled TTS even while model text keeps arriving", async () => {
    let release!: () => void;
    let started!: () => void;
    const ttsStarted = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<Buffer>(resolve => { release = () => resolve(pcm); });
    const controller = new AbortController();
    const run = streamLiveKitVoiceReply({ ...input(""), signal: controller.signal,
      deltas: (async function* () {
        while (!controller.signal.aborted) { yield "还有内容。"; await new Promise(resolve => setTimeout(resolve, 250)); }
      })(),
      synthesize: () => { started(); return gate; },
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await ttsStarted;
      const error = await Promise.race([
        run.then(() => undefined, error => error),
        // The public promise also waits for bounded SDK teardown (up to 3s).
        new Promise<undefined>(resolve => { deadline = setTimeout(() => resolve(undefined), 14_500); }),
      ]);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("语音合成连续 10 秒未返回新内容");
    } finally { if (deadline) clearTimeout(deadline); controller.abort(); release(); await run.catch(() => undefined); }
  }, 20_000);
  it("cancels a device-paused reply without forwarding any later audio", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = new Promise<void>(resolve => { entered = resolve; });
    const controller = new AbortController();
    const received: Buffer[] = [];
    const run = streamLiveKitVoiceReply({ ...input("你好。"), signal: controller.signal,
      synthesize: async function* () { yield pcm; yield pcm; },
      onAudio: async chunk => { received.push(chunk.audio); entered(); await gate; },
    });
    await first;
    controller.abort(new Error("confirmed interruption"));
    try { await expect(run).rejects.toThrow("confirmed interruption"); }
    finally { release(); }
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(received).toEqual([pcm]);
  }, 8_000);
  it("applies the false memory acknowledgement guard exactly once", async () => {
    const assess = vi.fn(async () => true);
    const confirm = vi.fn(async () => ({ status: "rejected" as const, written: 0, existing: 0, rejected: 1, failed: 0, cardIds: [], reasons: [] }));
    const audio: string[] = [];
    const result = await streamLiveKitVoiceReply({ ...input("我已经记住了。"), assessMemoryAcknowledgement: assess, confirmMemoryAcknowledgement: confirm,
      onAudio: chunk => { audio.push(chunk.text); },
    });
    expect(result.text).not.toContain("已经记住");
    expect(audio.join("")).not.toContain("已经记住");
    // Unambiguous completion claims use the actual receipt, without another model.
    expect(assess).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledTimes(1);
  }, 15_000);
  it("keeps feedback-only replies independent of the unconsumed model", async () => {
    const model = vi.fn();
    const result = await streamLiveKitVoiceReply({ ...input(""),
      deltas: { async *[Symbol.asyncIterator]() { model(); throw new Error("must not consume model"); } },
      memoryFeedbackOnly: true, memoryFeedback: "这次尚未保存记忆。",
    });
    expect(result.text).toBe("这次尚未保存记忆。");
    expect(model).not.toHaveBeenCalled();
  }, 8_000);
  it("propagates model and TTS failures", async () => {
    await expect(streamLiveKitVoiceReply({ ...input(""), deltas: (async function* () { throw new Error("model failed"); })() })).rejects.toThrow("model failed");
    await expect(streamLiveKitVoiceReply({ ...input("你好。"), synthesize: () => { throw new Error("TTS failed"); } })).rejects.toThrow("TTS failed");
  }, 15_000);
  it("terminates a TTS failure while model EOF is stalled", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const run = streamLiveKitVoiceReply({ ...input(""),
      deltas: (async function* () { yield "你好。"; await gate; })(),
      synthesize: async function* () { yield pcm; throw new Error("stream TTS failed"); },
    });
    try { await expect(run).rejects.toThrow("stream TTS failed"); }
    finally { release(); }
  }, 8_000);
  it.each(['invalid-pcm','segment-event'])("terminates local %s failure even when model EOF stalls", async kind => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const run = streamLiveKitVoiceReply({ ...input(''),
      deltas: (async function* () { yield '你好。'; await gate; })(),
      synthesize: () => kind === 'invalid-pcm' ? Buffer.from([1]) : pcm,
      onSegmentEvent: () => { if(kind === 'segment-event') throw new Error('segment callback failed'); },
    });
    try { await expect(run).rejects.toThrow(kind === 'invalid-pcm' ? 'PCM16' : 'segment callback failed'); }
    finally { release(); }
  },8000);
  it("aborts stalled TTS without handing off a late audio chunk", async () => {
    const controller = new AbortController();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ttsStarted = new Promise<void>(resolve => { started = resolve; });
    const onAudio = vi.fn();
    const run = streamLiveKitVoiceReply({ ...input("你好。"), signal: controller.signal, onAudio,
      synthesize: async function* () { started(); await gate; yield pcm; },
    });
    await ttsStarted;
    controller.abort(new Error("stop TTS"));
    await expect(run).rejects.toThrow("stop TTS");
    release();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(onAudio).not.toHaveBeenCalled();
  }, 8_000);
  it("aborts stalled model input without late audio", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const onAudio = vi.fn();
    const run = streamLiveKitVoiceReply({ ...input(""), signal: controller.signal, onAudio,
      deltas: (async function* () { await gate; yield "迟到了。"; })(),
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    controller.abort(new Error("stop reply"));
    await expect(run).rejects.toThrow("stop reply");
    release();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(onAudio).not.toHaveBeenCalled();
  }, 15_000);
});
