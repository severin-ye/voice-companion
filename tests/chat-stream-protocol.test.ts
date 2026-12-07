import { describe, expect, it, vi } from "vitest";
import { consumeChatEventStream, conversationStageLabel } from "../src/lib/chat-stream.js";

describe("typed chat event stream", () => {
  it("delivers partial assistant text before the response is complete", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"type":"session","sessionId":"s1","responseId":"r1"}\n{"type":"status","stage":"generate"}\n{"type":"delta","delta":"用户，","text":"用'));
        controller.enqueue(encoder.encode('户，"}\n{"type":"delta","delta":"我在呢。","text":"用户，我在呢。"}\n{"type":"done","provider":"mimo","text":"用户，我在呢。","sources":[]}\n'));
        controller.close();
      },
    });
    const events: string[] = [];
    const onEvent = vi.fn((event: { type: string; text?: string }) => {
      if (event.type === "delta") events.push(event.text || "");
    });

    await consumeChatEventStream(new Response(body, { status: 200 }), onEvent);

    expect(events).toEqual(["用户，", "用户，我在呢。"]);
    expect(onEvent.mock.calls.at(-1)?.[0]).toMatchObject({ type: "done", text: "用户，我在呢。" });
  });

  it("uses explicit, user-facing labels for every visible processing stage", () => {
    expect(conversationStageLabel("memory")).toBe("正在检索记忆");
    expect(conversationStageLabel("deciding_search")).toBe("正在判断是否需要联网");
    expect(conversationStageLabel("search")).toBe("正在联网搜索");
    expect(conversationStageLabel("generate")).toBe("正在组织回答");
    expect(conversationStageLabel("tts")).toBe("正在合成语音");
    expect(conversationStageLabel("playback")).toBe("正在播放");
  });
});
