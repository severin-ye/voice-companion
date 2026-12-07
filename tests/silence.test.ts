import { describe, expect, it } from "vitest";
import { SilenceDeadline } from "../shared/silence.js";

describe("sleep silence deadline", () => {
  it("ends a call after ten minutes without user speech", () => {
    const timer = new SilenceDeadline(600_000, 1_000);

    expect(timer.hasExpired(600_999)).toBe(false);
    expect(timer.hasExpired(601_000)).toBe(true);
  });

  it("resets whenever user speech is detected", () => {
    const timer = new SilenceDeadline(600_000, 1_000);
    timer.recordActivity(500_000);

    expect(timer.hasExpired(1_099_999)).toBe(false);
    expect(timer.hasExpired(1_100_000)).toBe(true);
  });
});
