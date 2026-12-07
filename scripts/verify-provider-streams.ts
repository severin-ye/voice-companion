import { existsSync, readFileSync } from "node:fs";
import dotenv from "dotenv";
import { openChatStream, type ChatInput } from "../server/chat.js";
import { synthesizeConfiguredSpeech } from "../server/speech-synthesis.js";
import { streamVoiceReply } from "../server/voice.js";
import { resolveSpeechRuntimeConfig } from "../shared/config.js";
import { resolvePrivateEnvPath } from "../shared/credentials.js";
import { fetchOfficial } from "../server/deepseek-tools.js";

const envPath = resolvePrivateEnvPath(process.env);
if (!existsSync(envPath)) throw new Error(`找不到正式私密配置：${envPath}`);
const env = { ...process.env, ...dotenv.parse(readFileSync(envPath, "utf8")) };
const speech = resolveSpeechRuntimeConfig(env);
const speechApiKey = speech.keySource ? env[speech.keySource]?.trim() : undefined;
if (!speechApiKey) throw new Error("DeepSeek 首段语音检查缺少豆包语音 API Key");

const providers = [
  { requested: "deepseek", required: ["DEEPSEEK_API_KEY"] },
] as const satisfies Array<{
  requested: ChatInput["requested"];
  required: readonly string[];
}>;

const firstDeltaLimitMs = Number(env.SUMOER_PROVIDER_FIRST_DELTA_LIMIT_MS || 15_000);

for (const provider of process.env.SUMOER_VERIFY_SEARCH_ONLY === "1" ? [] : providers) {
  const missing = provider.required.filter((key) => !env[key]?.trim());
  if (missing.length) {
    throw new Error(`${provider.requested} 真实流式检查缺少配置：${missing.join(", ")}`);
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new DOMException(`${provider.requested} 流式调用超过 30 秒`, "TimeoutError"));
  }, 30_000);
  const startedAt = performance.now();
  let firstDeltaMs: number | undefined;
  let firstAudioMs: number | undefined;
  try {
    const stream = await openChatStream({
      requested: provider.requested,
      system: "你正在执行连接与流式输出测试。只做极短回答。",
      user: "只回复：连接成功",
      webSearch: false,
      agent: {},
      env,
      signal: controller.signal,
    });
    const reply = await streamVoiceReply({
      deltas: stream.deltas,
      signal: controller.signal,
      onFirstDelta: () => {
        firstDeltaMs ??= Math.round(performance.now() - startedAt);
      },
      synthesize: (text, signal) => synthesizeConfiguredSpeech({env,
        text,



        signal,
      }),
      onAudio: () => {
        firstAudioMs ??= Math.round(performance.now() - startedAt);
      },
    });
    const totalMs = Math.round(performance.now() - startedAt);
    if (stream.provider !== provider.requested) {
      throw new Error(`${provider.requested} 错误地返回了 ${stream.provider}`);
    }
    if (!reply.text.trim() || firstDeltaMs === undefined || firstAudioMs === undefined) {
      throw new Error(`${provider.requested} 没有返回流式文本`);
    }
    if (firstDeltaMs > firstDeltaLimitMs) {
      throw new Error(
        `${provider.requested} 首字延迟 ${firstDeltaMs}ms，超过门槛 ${firstDeltaLimitMs}ms`,
      );
    }
    if (firstAudioMs > 20_000) {
      throw new Error(`${provider.requested} 首段语音延迟 ${firstAudioMs}ms，超过 20000ms 门槛`);
    }
    console.log(
      `${provider.requested} 真实语音链路通过：firstDeltaMs=${firstDeltaMs} firstAudioMs=${firstAudioMs} totalMs=${totalMs} chars=${reply.text.length}`,
    );
  } finally {
    clearTimeout(timeout);
  }
}

const searchAnswerProvider = "deepseek";
for (const query of ["搜索 Python pathlib 官方文档并读取原始页面，用一句话解释 pathlib 的作用。", "搜索并读取 DeepSeek 官方2026年10月17日公告，最新4.1 Flash的API模型名是什么？"]) {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("真实搜索验证超过 70 秒", "TimeoutError"));
  }, 70_000);
  const phases: string[] = [];
  try {
    const stream = await openChatStream({
      requested: searchAnswerProvider,
      system: "使用已检索的来源简短回答，不要猜测。",
      user: query,
      responseId: crypto.randomUUID(),
      webSearch: true,
      agent: {},
      env,
      signal: controller.signal,
      onSearchPhase: (phase) => phases.push(phase),
    });
    let text = "";
    for await (const delta of stream.deltas) text += delta;
    if (stream.provider !== searchAnswerProvider) {
      throw new Error(`真实搜索没有交给所选回答模型：expected=${searchAnswerProvider} actual=${stream.provider}`);
    }
    if (!phases.includes("search_quick") || !phases.includes("search_complete")) {
      throw new Error(`真实搜索未完成快速检索阶段：${query}`);
    }
    if (stream.metadata.search?.failure) throw new Error(`官方搜索失败：${stream.metadata.search.failure}`);
    if (!stream.metadata.sources.length || stream.metadata.sources.some((source) => !/^https?:\/\//iu.test(source.url))) {
      throw new Error(`真实搜索没有返回可追溯 HTTP 来源：${query}`);
    }
    if (stream.metadata.search?.retrievalProvider !== "deepseek") throw new Error("联网未使用 DeepSeek 官方接口");
    if (!text.trim()) throw new Error(`真实搜索回答为空：${query}`);
    console.log(`真实搜索通过：query=${query} search=DeepSeek-official answer=${stream.provider} sources=${stream.metadata.sources.length} searches=${stream.metadata.search?.toolUsage} pages=${stream.metadata.search?.pageUsage} chars=${text.length}`);
  } finally {
    clearTimeout(timeout);
  }
}

const fetchedPage = await fetchOfficial(env.DEEPSEEK_API_KEY!, "https://api-docs.deepseek.com/zh-cn/news/news261017/", AbortSignal.timeout(20_000));
if (!fetchedPage.content.trim()) throw new Error("官方 Fetch 没有返回正文");
console.log(`DeepSeek 官方 Fetch 通过：chars=${fetchedPage.content.length}`);
