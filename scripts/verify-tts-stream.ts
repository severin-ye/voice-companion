import { existsSync, readFileSync } from "node:fs";
import dotenv from "dotenv";
import { synthesizeConfiguredSpeech } from "../server/speech-synthesis.js";
import { resolveSpeechRuntimeConfig } from "../shared/config.js";
import { resolvePrivateEnvPath } from "../shared/credentials.js";

const envPath = resolvePrivateEnvPath(process.env);
if (!existsSync(envPath)) throw new Error(`找不到正式私密配置：${envPath}`);
const env = { ...process.env, ...dotenv.parse(readFileSync(envPath, "utf8")) };
const speech = resolveSpeechRuntimeConfig(env);
const apiKey = speech.ttsKeySource ? env[speech.ttsKeySource]?.trim() : undefined;
if (!apiKey) throw new Error("当前流式 TTS 检查缺少语音 API Key");

const controller = new AbortController();
const timeout = setTimeout(() => {
  controller.abort(new DOMException("当前流式 TTS 超过 30 秒", "TimeoutError"));
}, 30_000);
const startedAt = performance.now();
let firstAudioChunkMs: number | undefined;
let chunkCount = 0;
let byteCount = 0;

try {
  for await (const chunk of synthesizeConfiguredSpeech({env,
    text: "用户，我已经听明白了。接下来的话，我会慢慢说给用户听。",



    signal: controller.signal,
  })) {
    firstAudioChunkMs ??= Math.round(performance.now() - startedAt);
    chunkCount += 1;
    byteCount += chunk.byteLength;
  }
  const totalMs = Math.round(performance.now() - startedAt);
  if (firstAudioChunkMs === undefined || !byteCount) {
    throw new Error("当前流式 TTS 没有返回可播放 PCM 音频");
  }
  if (chunkCount < 2) {
    throw new Error(`当前流式 TTS 只返回 ${chunkCount} 个音频块，无法证明边合成边传输`);
  }
  if (firstAudioChunkMs > 10_000) {
    throw new Error(`当前流式 TTS 首包 ${firstAudioChunkMs}ms，超过 10000ms 门槛`);
  }
  console.log(
    `当前流式 TTS 通过：firstAudioChunkMs=${firstAudioChunkMs} totalMs=${totalMs} chunks=${chunkCount} bytes=${byteCount}`,
  );
} finally {
  clearTimeout(timeout);
}
