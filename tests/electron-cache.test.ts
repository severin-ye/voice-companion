import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("packaged Electron cache", () => {
  it("drops only stale web caches before loading the bundled UI", () => {
    const source = readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
    expect(source).toContain('storages: ["serviceworkers", "cachestorage"]');
    expect(source.indexOf("clearStorageData")).toBeLessThan(source.indexOf("window.loadURL"));
  });
});
