import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import dotenv from "dotenv";
import WebSocket from "ws";
import { synthesizeConfiguredSpeech } from "../server/speech-synthesis.js";
import { floatToPcm16, pcm16BytesToFloat32, resampleLinear } from "../src/lib/audio.js";
import { resolveSpeechRuntimeConfig } from "../shared/config.js";
import { resolvePrivateEnvPath } from "../shared/credentials.js";

const { isRuntimeRecordFresh } = createRequire(import.meta.url)("../desktop/runtime-record.cjs");
const IsolatedRuntime = z.object({
  serviceUrl: z.string().url(), runtimeMode: z.literal("isolated-test"), state: z.literal("ready"),
  instanceToken: z.string().min(1), dataIdentity: z.string().min(1), pid: z.number().int().positive(),
  heartbeatAt: z.string(), accessToken: z.string().min(32).optional(),
});

export function isolatedProbeTarget(value: unknown): z.infer<typeof IsolatedRuntime> {
  const runtime = IsolatedRuntime.parse(value);
  const url = new URL(runtime.serviceUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1"
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash
    || !isRuntimeRecordFresh(runtime)) throw new Error("语音探针只允许心跳有效的本机隔离实例");
  return runtime;
}

export function assertProbeIdentity(runtime: z.infer<typeof IsolatedRuntime>, value: unknown): void {
  z.object({
    ok: z.literal(true), instanceToken: z.literal(runtime.instanceToken),
    instance: z.object({ token: z.literal(runtime.instanceToken), pid: z.literal(runtime.pid),
      mode: z.literal("isolated-test"), dataIdentity: z.literal(runtime.dataIdentity) }),
  }).parse(value);
}

async function main(): Promise<void> {
  const runtimePath = process.argv[2];
  if (!runtimePath) throw new Error("用法：tsx scripts/verify-voice-websocket.ts <隔离实例 runtime.json>；禁止对正式实例执行");
  const runtime = isolatedProbeTarget(JSON.parse(readFileSync(runtimePath, "utf8")));
  const checkIdentity = async () => {
    const response = await fetch(new URL("/api/health", runtime.serviceUrl), { signal: AbortSignal.timeout(5_000), headers: runtime.accessToken ? { "X-Sumoer-Access": runtime.accessToken } : {} });
    if (!response.ok) throw new Error(`隔离实例健康检查失败：${response.status}`);
    assertProbeIdentity(runtime, await response.json());
  };
  await checkIdentity();
  const voiceUrl = new URL("/api/voice", runtime.serviceUrl);
  voiceUrl.protocol = "ws:";
  const url = voiceUrl.toString();
  const envPath = resolvePrivateEnvPath(process.env);
  if (!existsSync(envPath)) throw new Error(`找不到正式私密配置：${envPath}`);
  const env = { ...process.env, ...dotenv.parse(readFileSync(envPath, "utf8")) };
  const speech = resolveSpeechRuntimeConfig(env);
  const apiKey = speech.keySource ? env[speech.keySource]?.trim() : undefined;
  if (!apiKey) throw new Error("真实语音 WebSocket 检查缺少豆包语音 API Key");

  const ttsChunks: Buffer[] = [];
  for await (const chunk of synthesizeConfiguredSpeech({env,
    text: process.argv[3] || "墨儿，请简短回答我。",



    signal: AbortSignal.timeout(30_000),
  })) ttsChunks.push(chunk);
  const pcm24k = pcm16BytesToFloat32(Buffer.concat(ttsChunks));
  const pcm16k = floatToPcm16(resampleLinear(pcm24k, 24_000, 16_000));
  const audio = Buffer.from(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength).toString("base64");
  await checkIdentity();
  const provider = z.enum(["auto", "mimo", "doubao", "deepseek"]).parse(process.argv[4] || "auto");
  await verifyVoiceWebSocket(url, audio, process.argv[3] ? 110_000 : 45_000, runtime.accessToken, provider);
}

export async function verifyVoiceWebSocket(url: string, audio: string, timeoutMs = 45_000, accessToken?: string, provider: "auto" | "mimo" | "doubao" | "deepseek" = "auto"): Promise<void> {
  await new Promise<void>((resolveResult, reject) => {
    const socket = new WebSocket(url, { headers: accessToken ? { "X-Sumoer-Access": accessToken } : {} });
    let settled = false;
    let responseId: string | undefined;
    let completionSent = false;
    const timeout = setTimeout(() => {
      finish(() => reject(new Error("语音协议探针超时")));
    }, timeoutMs);
    let userTextLength = 0;
    let assistantTextLength = 0;
    let audioChunks = 0;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.terminate();
      callback();
    };
    socket.once("open", () => {
      socket.send(JSON.stringify({
        type: "utterance",
        audio,
        sessionId: `voice-live-${Date.now()}`,
        provider,
        sleepMode: false,
        contextRounds: 50,
        endedAt: Date.now(),
      }));
    });
    socket.on("message", (raw) => {
      if (settled) return;
      try {
      const message = JSON.parse(raw.toString()) as Record<string, any>;
      if (message.type === "error") {
        finish(() => reject(new Error(String(message.message || "语音服务错误"))));
        return;
      }
      if (message.type === "transcript" && message.role === "user" && message.final === true) {
        if (responseId) throw new Error("语音探针收到重复用户提交");
        responseId = z.string().min(1).parse(message.responseId);
        userTextLength = z.string().trim().min(1).parse(message.text).length;
      }
      if (message.type === "audio") {
        if (!responseId || message.responseId !== responseId || completionSent) throw new Error("音频回合或阶段不符");
        if (!Buffer.from(z.string().min(1).parse(message.audio), "base64").length) throw new Error("收到空音频");
        audioChunks += 1;
      }
      if (message.type === "response_end") {
        if (!responseId || message.responseId !== responseId || !userTextLength || !audioChunks || completionSent) {
          throw new Error("生成结束时语音链路不完整或重复结束");
        }
        completionSent = true;
        // Protocol simulation only: this probe has no speaker and proves no physical playback.
        socket.send(JSON.stringify({
          type: "playback_complete",
          responseId: message.responseId,
        }));
      }
      if (message.type === "transcript" && message.role === "assistant" && message.final === true) {
        assistantTextLength = z.string().trim().min(1).parse(message.text).length;
        if (!completionSent || message.responseId !== responseId || !userTextLength || audioChunks < 1) {
          finish(() => reject(new Error(
            `真实语音链路不完整：user=${userTextLength} assistant=${assistantTextLength} audioChunks=${audioChunks}`,
          )));
          return;
        }
        finish(() => {
          console.log(
            `语音协议链路通过（模拟播放回执，非麦克风/扬声器验收）：userChars=${userTextLength} assistantChars=${assistantTextLength} audioChunks=${audioChunks}`,
          );
          resolveResult();
        });
      }
      } catch (error) { finish(() => reject(error)); }
    });
    socket.once("error", (error) => finish(() => reject(error)));
    socket.once("close", () => finish(() => reject(new Error("完整回执前语音连接已断开"))));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
