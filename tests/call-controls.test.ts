import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("call controls", () => {
  it("does not show an unfinished mute control", () => {
    const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(appSource).not.toContain('aria-label="静音"');
    expect(appSource).not.toMatch(/\bMic(?:Off)?\b/);
  });
});
