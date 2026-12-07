import { describe, expect, it } from "vitest";
import * as voiceSession from "../src/lib/voice-session.js";

describe("conversation auto scroll", () => {
  it("follows new messages only while the user remains near the bottom", () => {
    const shouldFollow = (voiceSession as any).shouldFollowConversation;
    expect(shouldFollow({ scrollTop: 700, clientHeight: 300, scrollHeight: 1018 })).toBe(true);
    expect(shouldFollow({ scrollTop: 500, clientHeight: 300, scrollHeight: 1018 })).toBe(false);
  });
});
