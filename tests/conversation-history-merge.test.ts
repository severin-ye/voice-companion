import { describe, expect, it } from "vitest";
import { mergeConversationHistory } from "../src/lib/conversation-history.js";

describe("conversation history reconciliation", () => {
  it("keeps an in-flight assistant reply after the user turn when polling replaces the optimistic user row", () => {
    const current = [
      { id: 20, sessionId: "older", role: "assistant" as const, content: "旧话" },
      { id: "optimistic-user", sessionId: "call-1", role: "user" as const, content: "现在是几点？" },
      { id: "voice:assistant:reply-1", sessionId: "call-1", role: "assistant" as const, content: "用户，现在是晚上八点。" },
    ];
    const server = [
      { id: 20, sessionId: "older", role: "assistant" as const, content: "旧话" },
      { id: 21, sessionId: "call-1", role: "user" as const, content: "现在是几点？" },
    ];

    expect(mergeConversationHistory(current, server).map((item) => item.id)).toEqual([
      20,
      21,
      "voice:assistant:reply-1",
    ]);
  });
});
