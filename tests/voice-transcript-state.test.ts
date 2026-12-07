import { describe, expect, it } from "vitest";
import { applyVoiceMessageToHistory } from "../src/lib/voice-transcript-state.js";

describe("streamed voice transcript state", () => {
  it("updates one assistant bubble from partial text through the final transcript", () => {
    const options = {
      sessionId: "session-1",
      now: () => "2026-09-01T00:00:00.000Z",
      createId: () => "fallback-id",
    };
    const partial = applyVoiceMessageToHistory([], {
      kind: "transcript",
      role: "assistant",
      text: "用户，",
      final: false,
      responseId: "reply-1",
    }, options);
    const continued = applyVoiceMessageToHistory(partial, {
      kind: "transcript",
      role: "assistant",
      text: "用户，我正在说给你听。",
      final: false,
      responseId: "reply-1",
    }, options);
    const completed = applyVoiceMessageToHistory(continued, {
      kind: "transcript",
      role: "assistant",
      text: "用户，我正在说给你听。",
      final: true,
      responseId: "reply-1",
    }, options);

    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      id: "voice:assistant:reply-1",
      role: "assistant",
      content: "用户，我正在说给你听。",
      sessionId: "session-1",
    });
  });

  it("keeps generated assistant text when an interruption has no played prefix", () => {
    const current = [{
      id: "voice:assistant:reply-2",
      role: "assistant" as const,
      content: "这段还没有说完",
    }];

    expect(applyVoiceMessageToHistory(current, {
      kind: "interrupted",
      responseId: "reply-2",
    }, {
      sessionId: "session-1",
      now: () => "2026-09-01T00:00:00.000Z",
      createId: () => "fallback-id",
    })).toEqual(current);
  });

  it("does not create an empty assistant bubble for an interruption before visible text", () => {
    expect(applyVoiceMessageToHistory([], {
      kind: "interrupted",
      responseId: "reply-no-text",
    }, {
      sessionId: "session-1",
      now: () => "2026-09-01T00:00:00.000Z",
      createId: () => "fallback-id",
    })).toEqual([]);
  });

  it("keeps the full generated text when interrupted", () => {
    const current = [{
      id: "voice:assistant:reply-spoken",
      role: "assistant" as const,
      content: "今天天气很好",
      createdAt: "2026-09-01T00:00:00.000Z",
    }];

    expect(applyVoiceMessageToHistory(current, {
      kind: "interrupted",
      responseId: "reply-spoken",
      spokenPrefix: "今天天气",
    }, {
      sessionId: "session-1",
      now: () => "2026-09-01T00:01:00.000Z",
      createId: () => "fallback-id",
    })).toEqual([expect.objectContaining({
      id: "voice:assistant:reply-spoken",
      content: "今天天气很好",
      createdAt: "2026-09-01T00:00:00.000Z",
    })]);
  });

  it("removes only the failed unfinished assistant bubble named by a speech error", () => {
    const current = [
      { id: "voice:assistant:reply-1", role: "assistant" as const, content: "旧回答" },
      { id: "voice:assistant:reply-2", role: "assistant" as const, content: "未说完的回答" },
    ];

    expect(applyVoiceMessageToHistory(current, {
      kind: "error",
      code: "speech_error",
      message: "第二段语音合成失败",
      responseId: "reply-2",
    }, {
      sessionId: "session-1",
      now: () => "2026-09-01T00:00:00.000Z",
      createId: () => "fallback-id",
    })).toEqual([current[0]]);
  });
});
