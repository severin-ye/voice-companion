import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

describe("packaged runtime environment", () => {
  it("loads private provider keys before the server starts", () => {
    const directory = mkdtempSync(join(tmpdir(), "sumoer-env-"));
    const envPath = join(directory, ".env.local");
    writeFileSync(envPath, "ARK_API_KEY=ark-test\nARK_MODEL=model-test\nDOUBAO_SPEECH_API_KEY=speech-test\n", "utf8");
    try {
      expect(() => require("../desktop/runtime-env.cjs")).not.toThrow();
      const { loadRuntimeEnvFile } = require("../desktop/runtime-env.cjs");
      const target: Record<string, string | undefined> = {};
      const loaded = loadRuntimeEnvFile(envPath, target);
      expect(loaded).toEqual(["ARK_API_KEY", "ARK_MODEL", "DOUBAO_SPEECH_API_KEY"]);
      expect(target.ARK_API_KEY).toBe("ark-test");
      expect(target.ARK_MODEL).toBe("model-test");
      expect(target.DOUBAO_SPEECH_API_KEY).toBe("speech-test");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("pins Mem0 to the canonical data repository after legacy relative paths are loaded", () => {
    const directory = mkdtempSync(join(tmpdir(), "sumoer-env-paths-"));
    const envPath = join(directory, ".env.local");
    const dataDir = join(directory, "data");
    writeFileSync(
      envPath,
      "ARK_API_KEY=ark-test\nSUMOER_MEM0_HISTORY=./data/mem0-history.db\nSUMOER_MEM0_VECTORS=./data/mem0-vectors.db\n",
      "utf8",
    );
    try {
      const { loadRuntimeEnvFile, pinCanonicalDataPaths } = require("../desktop/runtime-env.cjs");
      const target: Record<string, string | undefined> = {};
      loadRuntimeEnvFile(envPath, target);
      const pinned = pinCanonicalDataPaths(target, dataDir);

      expect(target.ARK_API_KEY).toBe("ark-test");
      expect(target.SUMOER_DATA_DIR).toBe(dataDir);
      expect(target.SUMOER_MEM0_HISTORY).toBe(join(dataDir, "mem0-history.db"));
      expect(target.SUMOER_MEM0_VECTORS).toBe(join(dataDir, "mem0-vectors.db"));
      expect(pinned).toEqual({
        dataDir,
        historyDbPath: join(dataDir, "mem0-history.db"),
        vectorsDbPath: join(dataDir, "mem0-vectors.db"),
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
