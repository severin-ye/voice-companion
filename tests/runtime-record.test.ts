import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const runtime = require("../desktop/runtime-record.cjs") as {
  writeRuntimeRecord: (path: string, record: Record<string, unknown>) => void;
  readRuntimeRecord: (path: string) => Record<string, unknown> | undefined;
  removeOwnedRuntimeRecord: (path: string, token: string) => boolean;
  isRuntimeRecordFresh: (record: Record<string, unknown>, now?: number, maxAgeMs?: number) => boolean;
};

describe("desktop runtime record", () => {
  it("writes atomically, rejects stale heartbeats and only removes the owning instance", () => {
    const directory = mkdtempSync(join(tmpdir(), "sumoer-runtime-"));
    const path = join(directory, "runtime.json");
    try {
      const now = Date.now();
      runtime.writeRuntimeRecord(path, { instanceToken: "owner", heartbeatAt: new Date(now).toISOString() });
      expect(JSON.parse(readFileSync(path, "utf8")).instanceToken).toBe("owner");
      expect(runtime.isRuntimeRecordFresh(runtime.readRuntimeRecord(path)!, now)).toBe(true);
      expect(runtime.isRuntimeRecordFresh(runtime.readRuntimeRecord(path)!, now + 20_000)).toBe(false);
      expect(runtime.removeOwnedRuntimeRecord(path, "someone-else")).toBe(false);
      expect(runtime.removeOwnedRuntimeRecord(path, "owner")).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
