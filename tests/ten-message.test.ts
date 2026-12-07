import { describe, expect, it } from "vitest";
import { parseVoiceMessage } from "../src/lib/voice-message.js";

describe("voice websocket messages", () => {
  it("extracts final user and assistant transcripts", () => {
    expect(
      parseVoiceMessage(
        JSON.stringify({
          type: "transcript",
          role: "user",
          text: "用户回来了",
          final: true,
        }),
      ),
    ).toMatchObject({ kind: "transcript", role: "user", final: true });
  });

  it("rejects malformed server messages without inventing content", () => {
    expect(parseVoiceMessage("not-json")).toEqual({ kind: "unknown" });
  });
});
