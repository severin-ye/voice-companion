import type { MemoryConfig } from "mem0ai/oss";
import type { RequestedProvider } from "../shared/provider.js";
import { resolve } from "node:path";

/** Memory extraction is a separate workload from the user's conversational model. */
export function memoryProvider(env: NodeJS.ProcessEnv): RequestedProvider {
  const configured = env.SUMOER_MEMORY_PROVIDER;
  if (configured && !["mimo", "doubao", "deepseek", "auto"].includes(configured)) throw new Error("SUMOER_MEMORY_PROVIDER 配置无效");
  return "deepseek";
}

type LangchainCompatibleEmbedder = {
  embedQuery(text: string): Promise<number[]>;
  embedDocuments(texts: string[]): Promise<number[][]>;
};

export function buildMem0Config(
  env: Record<string, string | undefined>,
  embedder: LangchainCompatibleEmbedder,
): MemoryConfig {
  const dimensions = Number(env.ARK_EMBEDDING_DIMS || 2048);
  const dataDir = resolve(env.SUMOER_APP_ROOT || process.cwd(), env.SUMOER_DATA_DIR || "data");
  return {
    version: "v1.1",
    llm: {
      provider: "openai",
      config: {
        apiKey: env.DEEPSEEK_API_KEY,
        baseURL: env.DEEPSEEK_BASE_URL || "https://api.deepseek.com",
        model: "deepseek-flash",
        temperature: 0.1,
      },
    },
    embedder: {
      provider: "langchain",
      config: {
        model: embedder,
        embeddingDims: dimensions,
      },
    },
    vectorStore: {
      provider: "memory",
      config: {
        collectionName: "sumoer_memories",
        dimension: dimensions,
        dbPath: env.SUMOER_MEM0_VECTORS || resolve(dataDir, "mem0-vectors.db"),
      },
    },
    historyDbPath: env.SUMOER_MEM0_HISTORY || resolve(dataDir, "mem0-history.db"),
    customInstructions:
      "只提取用户明确说过或明确确认的长期事实、偏好和经历。不要推测情绪史、住址、人际关系或未确认事件。遇到否定和纠正时，以最新明确陈述为准。",
  };
}
