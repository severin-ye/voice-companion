import { describe, expect, it } from "vitest";
import { createSeedFingerprint, shouldImportSeed } from "../shared/seed.js";

describe("initial memory seed", () => {
  it("imports the handoff memory exactly once for an unchanged source", () => {
    const fingerprint = createSeedFingerprint("可信初始记忆");

    expect(shouldImportSeed(undefined, fingerprint)).toBe(true);
    expect(shouldImportSeed(fingerprint, fingerprint)).toBe(false);
  });
});
