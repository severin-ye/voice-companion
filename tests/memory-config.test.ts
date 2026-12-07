import { describe, expect, it } from "vitest";
import { buildMem0Config, memoryProvider } from "../server/memory-config.js";
import { resolve } from "node:path";

describe("Mem0 production configuration", () => {
  it("keeps both memory databases in the selected persistent data directory", () => {
    const config = buildMem0Config({ SUMOER_DATA_DIR: resolve("persistent-phone-data") },
      { embedQuery: async () => [], embedDocuments: async () => [] });
    expect(config.historyDbPath).toBe(resolve("persistent-phone-data", "mem0-history.db"));
    expect(config.vectorStore.config.dbPath).toBe(resolve("persistent-phone-data", "mem0-vectors.db"));
  });
  it("selects and validates a memory model independently of the chat model", () => {
    expect(memoryProvider({ ARK_API_KEY: "test", ARK_MODEL: "model" })).toBe("deepseek");
    expect(memoryProvider({ SUMOER_MEMORY_PROVIDER: "mimo" })).toBe("deepseek");
    expect(memoryProvider({})).toBe("deepseek");
    expect(() => memoryProvider({ SUMOER_MEMORY_PROVIDER: "typo" })).toThrow();
  });
  it("persists vectors locally without Qdrant or Docker", () => {
    const config = buildMem0Config(
      {
        ARK_API_KEY: "ark",
        ARK_MODEL: "doubao-seed-character",
        ARK_EMBEDDING_MODEL: "doubao-embedding-vision-251215",
        ARK_EMBEDDING_DIMS: "2048",
        SUMOER_MEM0_HISTORY: "C:/data/history.db",
        SUMOER_MEM0_VECTORS: "C:/data/vectors.db",
      },
      { embedQuery: async () => [], embedDocuments: async () => [] },
    );

    expect(config.vectorStore).toEqual({
      provider: "memory",
      config: {
        collectionName: "sumoer_memories",
        dimension: 2048,
        dbPath: "C:/data/vectors.db",
      },
    });
    expect(config.embedder.provider).toBe("langchain");
    expect(JSON.stringify(config)).not.toContain("qdrant");
  });
});
