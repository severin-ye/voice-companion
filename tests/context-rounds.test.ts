import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_ROUNDS,
  normalizeContextRounds,
} from "../src/lib/context-rounds.js";

describe("editable short-term context rounds", () => {
  it("defaults to 50 and accepts a bounded manual integer", () => {
    expect(normalizeContextRounds("")).toBe(DEFAULT_CONTEXT_ROUNDS);
    expect(normalizeContextRounds("80")).toBe(80);
    expect(normalizeContextRounds("12.9")).toBe(12);
    expect(normalizeContextRounds("0")).toBe(1);
    expect(normalizeContextRounds("9999")).toBe(500);
  });

  it("passes the setting through both text and voice requests", () => {
    const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
    const voice = readFileSync(new URL("../src/lib/voice-session.ts", import.meta.url), "utf8");
    const server = readFileSync(new URL("../server/index.ts", import.meta.url), "utf8");
    const voiceServer = readFileSync(new URL("../server/voice.ts", import.meta.url), "utf8");
    expect(app).toContain("contextRounds");
    expect(voice).toContain("contextRounds: this.options.contextRounds");
    expect(server).toContain("conversationHistory(store.listRollingContextTurns(id, rounds))");
    expect(voiceServer).toContain("(input.store.listRollingContextTurns ?? input.store.listContextTurns).call(input.store, message.sessionId, message.contextRounds)");
  });
});
