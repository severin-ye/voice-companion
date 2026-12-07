import { describe, expect, it, vi } from "vitest";
import { streamVoiceReply } from "../server/voice/reply-stream.js";
import { assistantSegmentsToModelText, assistantTurnToModelText } from "../shared/assistant-content.js";

async function speak(chunks: string[]) {
  const audio: Array<{ text: string; sourceOffsets: number[] }> = [];
  const synthesize = vi.fn(async (text: string) => Buffer.from(text));
  const result = await streamVoiceReply({
    deltas: (async function* () { yield* chunks; })(), synthesize,
    onAudio: chunk => { audio.push(chunk); },
  });
  return { result, audio, synthesize, spoken: audio.map(a => a.text).join("") };
}

describe("Markdown speech projection", () => {
  const cases = [
    ["# 标题\n\n> **加粗**与*斜体*。\n\n- 第一项\n- 第二项", "标题加粗与斜体。第一项第二项"],
    ["请看[车次（K437）](https://example.com/a_(b))，用 `C++` 和 `3.14`。", "请看车次（K437），用 C++ 和 3.14。"],
    ["![一只猫](cat.png) &amp; &#x4E2D; &copy;。", "一只猫 & 中 ©。"],
    ["先说。\n\n```ts\nconsole.log('不要读');\n```\n\n后说。", "先说。代码请看屏幕后说。"],
    ["先说。\n\n    const a = 1;\n    a++;\n\n后说。", "先说。代码请看屏幕后说。"],
    ["| 名称 | 数量 |\n| --- | --- |\n| 车次 | 437 |\n\n结束。", "表格请看屏幕结束。"],
    ["名称 | 数量\n--- | ---\n车次 | 437\n\n结束。", "表格请看屏幕结束。"],
    ["[声音（轻声）](https://example.com)。", "声音（轻声）。"],
    ["```xml\n<voice>不要吞掉源码</voice>\n```\n\n好了。", "代码请看屏幕好了。"],
    ["`<voice>literal</voice>`。", "<voice>literal</voice>。"],
  ];
  for (const [source, expected] of cases) {
    it(`projects identically at every split: ${source.slice(0, 18)}`, async () => {
      for (let i = 0; i <= source.length; i++) {
        const { result, spoken } = await speak([source.slice(0, i), source.slice(i)]);
        expect(spoken).toBe(expected);
        expect(result.text).toBe(source);
        expect(assistantSegmentsToModelText(result.contentSegments)).toBe(source);
      }
      expect((await speak([...source])).spoken).toBe(expected);
    });
  }
  it("keeps voice context separate from link parentheses", async () => {
    const source = "<voice>轻声</voice>[车次](https://example.com)。<action>点头</action>好了。";
    const { spoken, synthesize } = await speak([...source]);
    expect(spoken).toBe("车次。（点头）好了。");
    expect(synthesize.mock.calls[0][0]).toBe("车次。");
  });
  it("retains legacy ASCII voice cues while preserving ordinary parentheses", async () => {
    const { spoken, result } = await speak(["(轻声)车次 (K437) 到了。"]);
    expect(spoken).toBe("车次 (K437) 到了。");
    expect(result.contentSegments[0]).toEqual({ kind: "voice", text: "轻声" });
  });
  it("maps projected speech back into the full unchanged model reply", async () => {
    const source = "**你好**。\n\n[车次](https://example.com)还没说。";
    const { result, audio } = await speak([source]);
    const first = audio[0];
    expect(first.text).toBe("你好。");
    expect(assistantTurnToModelText(result.text, result.contentSegments, {
      interrupted: true, incomplete: true, spokenPrefix: first.text,
      modelTextOffset: first.sourceOffsets.at(-1),
    })).toBe("**你好**。\n[用户在此打断；以下为已生成但未播给用户的内容（播放位置为估计）]\n\n\n[车次](https://example.com)还没说。");
  });
  it("starts plain speech before the model completes and stops after cancellation", async () => {
    const abort = new AbortController();
    const synthesize = vi.fn(async () => Buffer.from("audio"));
    const onAudio = vi.fn(() => abort.abort());
    await expect(streamVoiceReply({
      deltas: (async function* () { yield "普通正文。"; await new Promise(r => setTimeout(r, 10)); yield "**不再朗读**。"; })(),
      synthesize, onAudio, signal: abort.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(onAudio).toHaveBeenCalledTimes(1);
  });
  it("does not synthesize empty or formatting-only replies", async () => {
    for (const source of ["", "***", "#", "---", "_ ** ~~"]) expect((await speak([source])).synthesize).not.toHaveBeenCalled();
  });
});
