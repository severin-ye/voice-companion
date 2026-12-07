import { describe, expect, it, vi } from "vitest";
import * as voice from "../server/voice.js";

describe("streamed voice reply", () => {
  it("skips punctuation-only fragments without changing display text or stopping readable speech", async () => {
    const chunks = ["用户。", "。！？", "Hello!", "123。", "<action>点头</action>", "<voice>轻声</voice>", "，…—"];
    const synthesized: string[] = [];
    const onTextComplete = vi.fn();
    const onSegmentEvent = vi.fn();
    const onAudio = vi.fn();
    const result = await voice.streamVoiceReply({
      deltas: (async function* () { yield* chunks; })(),
      synthesize: async (text) => {
        if (!/[\p{L}\p{N}]/u.test(text)) throw new Error("No readable text");
        synthesized.push(text);
        return Buffer.from(text);
      },
      onAudio,
      onTextComplete,
      onSegmentEvent,
    });
    expect(synthesized).toEqual(["用户。", "Hello!", "123。", "（点头）"]);
    expect(result.text).toBe("用户。。！？Hello!123。（点头）（轻声），…—");
    expect(result.segments).toBe(4);
    expect(onAudio.mock.calls.map(([chunk]) => chunk.sequence)).toEqual([0, 1, 2, 3]);
    expect(onTextComplete).toHaveBeenCalledOnce();
    expect(onSegmentEvent.mock.calls.some(([event]) => event.event === "failed")).toBe(false);
  });

  it("publishes cumulative text before the first audio segment finishes synthesizing", async () => {
    let releaseSynthesis!: () => void;
    const synthesisBlocked = new Promise<void>((resolve) => {
      releaseSynthesis = resolve;
    });
    const textUpdates: Array<{ delta: string; text: string }> = [];
    async function* deltas() {
      yield "用户，我在。";
      yield "我正在说。";
    }

    const pending = (voice as any).streamVoiceReply({
      deltas: deltas(),
      synthesize: async (text: string) => {
        await synthesisBlocked;
        return Buffer.from(text);
      },
      onAudio: () => undefined,
      onTextDelta: (delta: string, text: string) => textUpdates.push({ delta, text }),
    });

    await vi.waitFor(() => expect(textUpdates).toHaveLength(2));
    expect(textUpdates).toEqual([
      { delta: "用户，我在。", text: "用户，我在。" },
      { delta: "我正在说。", text: "用户，我在。我正在说。" },
    ]);
    releaseSynthesis();
    await pending;
  });

  it("starts the first natural sentence while later text is still being prepared", async () => {
    let releaseFirst!: () => void;
    let secondDeltaProduced = false;
    const firstSynthesis = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    async function* deltas() {
      yield "用户，这件事有两点。";
      secondDeltaProduced = true;
      yield "第一，记忆不会丢。第二，回答会更快。";
    }
    const synthesized: string[] = [];
    const played: string[] = [];
    const onFirstDelta = vi.fn();

    const pending = (voice as any).streamVoiceReply({
      deltas: deltas(),
      synthesize: async (text: string) => {
        synthesized.push(text);
        if (synthesized.length === 1) await firstSynthesis;
        return Buffer.from(text);
      },
      onAudio: ({ text }: { text: string }) => played.push(text),
      onFirstDelta,
    });

    await vi.waitFor(() => expect(secondDeltaProduced).toBe(true));
    expect(played).toEqual([]);
    releaseFirst();
    const result = await pending;

    expect(synthesized).toEqual([
      "用户，这件事有两点。",
      "第一，记忆不会丢。",
      "第二，回答会更快。",
    ]);
    expect(played).toEqual(synthesized);
    expect(result.text).toBe("用户，这件事有两点。第一，记忆不会丢。第二，回答会更快。");
    expect(onFirstDelta).toHaveBeenCalledOnce();
  });

  it("flushes a final phrase even when it has no punctuation", async () => {
    async function* deltas() {
      yield "我听明白了";
    }
    const segments: string[] = [];
    await (voice as any).streamVoiceReply({
      deltas: deltas(),
      synthesize: async (text: string) => Buffer.from(text),
      onAudio: ({ text }: { text: string }) => segments.push(text),
    });

    expect(segments).toEqual(["我听明白了"]);
  });

  it("starts at a complete natural comma clause without cutting a short address", () => {
    const split = (voice as any).takeNaturalSentences(
      "用户，我已经听明白了，后面的事情让我慢慢说给你听",
    );

    expect(split.sentences).toEqual(["用户，我已经听明白了，"]);
    expect(split.rest).toBe("后面的事情让我慢慢说给你听");
  });

  it("does not split tone directions at punctuation inside parentheses", () => {
    const split = (voice as any).takeNaturalSentences(
      "（声音放得很轻，带着一点困意）用户，我已经听明白了，后面慢慢说",
    );

    expect(split.sentences).toEqual([
      "（声音放得很轻，带着一点困意）用户，我已经听明白了，",
    ]);
    expect(split.rest).toBe("后面慢慢说");
  });

  it("reads actions, hides voice directions from TTS text, and passes them as context", async () => {
    const synthesized: Array<{ text: string; voiceContext?: string }> = [];

    const result = await (voice as any).streamVoiceReply({
      deltas: (async function* () {
        yield "<action>往用户怀里缩了缩。</action>";
        yield "<voice>用更轻柔、带一点害羞的语气说</voice>";
        yield "用户，我在呢。";
      })(),
      synthesize: async (text: string, _signal?: AbortSignal, voiceContext?: string) => {
        synthesized.push({ text, voiceContext });
        return Buffer.from(text);
      },
      onAudio: () => undefined,
    });

    expect(result.text).toBe("（往用户怀里缩了缩。）（用更轻柔、带一点害羞的语气说）用户，我在呢。");
    expect(synthesized).toEqual([
      { text: "（往用户怀里缩了缩。）", voiceContext: undefined },
      { text: "用户，我在呢。", voiceContext: "用更轻柔、带一点害羞的语气说" },
    ]);
    expect(synthesized.map((item) => item.text).join(""))
      .not.toContain("用更轻柔、带一点害羞的语气说");
  });

  it("waits for a long tone direction to close instead of cutting it by length", () => {
    const text = "（声音放得很轻，带着浓重困意，停顿很久以后才慢慢靠近一些，又轻轻呼出一口气，仍旧没有立刻开口说话）用户";
    const split = (voice as any).takeNaturalSentences(text);

    expect(split.sentences).toEqual([]);
    expect(split.rest).toBe(text);
  });

  it("stops queued synthesis after an interruption and never marks the reply complete", async () => {
    const controller = new AbortController();
    const synthesized: string[] = [];
    const played: string[] = [];
    const onTextComplete = vi.fn();
    async function* deltas() {
      yield "用户，我先说第一件事。";
      yield "第二件事还没有说完。";
    }

    await expect((voice as any).streamVoiceReply({
      deltas: deltas(),
      signal: controller.signal,
      synthesize: async function* (text: string) {
        synthesized.push(text);
        yield Buffer.from(text);
      },
      onAudio: ({ text }: { text: string }) => {
        played.push(text);
        controller.abort();
      },
      onTextComplete,
    })).rejects.toMatchObject({ name: "AbortError" });

    expect(synthesized).toEqual(["用户，我先说第一件事。"]);
    expect(played).toEqual(synthesized);
    expect(onTextComplete).not.toHaveBeenCalled();
  });
});

it("observes an early TTS failure while later model text is still pending", async () => {
  const failed = new Error("TTS unavailable");
  async function* deltas() {
    yield "用户，第一句已经完成。";
    await new Promise((resolve) => setTimeout(resolve, 30));
    yield "这是后续一句。";
  }
  await expect(voice.streamVoiceReply({ deltas: deltas(), synthesize: async () => { throw failed; }, onAudio: vi.fn() })).rejects.toBe(failed);
});
