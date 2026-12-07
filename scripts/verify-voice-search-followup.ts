import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import dotenv from "dotenv";
import WebSocket from "ws";
import { synthesizeConfiguredSpeech } from "../server/speech-synthesis.js";
import { resolveSpeechRuntimeConfig } from "../shared/config.js";
import { resolvePrivateEnvPath } from "../shared/credentials.js";
import type { SearchResult } from "../shared/chat-events.js";
import { floatToPcm16, pcm16BytesToFloat32, resampleLinear } from "../src/lib/audio.js";
import { assertProbeIdentity, isolatedProbeTarget } from "./verify-voice-websocket.js";

const FIRST_UTTERANCE = "搜索一下今天的新闻。";
const FOLLOW_UP_UTTERANCE = "查到了吗？";

async function synthesizeAsrAudio(text: string, env: NodeJS.ProcessEnv): Promise<string> {
  const speech = resolveSpeechRuntimeConfig(env);
  const apiKey = speech.keySource ? env[speech.keySource]?.trim() : undefined;
  if (!apiKey) throw new Error("真实语音跟进检查缺少豆包语音 API Key");
  const chunks: Buffer[] = [];
  for await (const chunk of synthesizeConfiguredSpeech({env,
    text, speaker: speech.speaker, resourceId: speech.ttsResourceId,
    url: env.DOUBAO_TTS_URL, signal: AbortSignal.timeout(30_000),
  })) chunks.push(chunk);
  const pcm24k = pcm16BytesToFloat32(Buffer.concat(chunks));
  const pcm16k = floatToPcm16(resampleLinear(pcm24k, 24_000, 16_000));
  return Buffer.from(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength).toString("base64");
}

async function main(): Promise<void> {
  const runtimePath = process.argv[2];
  if (!runtimePath) throw new Error("用法：tsx scripts/verify-voice-search-followup.ts <隔离实例 runtime.json> [报告路径]；禁止对正式实例执行");
  const outputPath = resolve(process.argv[3] || ".runtime/voice-search-followup-verification.json");
  const runtime = isolatedProbeTarget(JSON.parse(readFileSync(runtimePath, "utf8")));
  const headers: Record<string, string> = runtime.accessToken ? { "X-Sumoer-Access": runtime.accessToken } : {};
  const checkIdentity = async () => {
    const response = await fetch(new URL("/api/health", runtime.serviceUrl), {
      headers, signal: AbortSignal.timeout(5_000),
    });
    assert(response.ok, `隔离实例健康检查失败：${response.status}`);
    assertProbeIdentity(runtime, await response.json());
  };
  const startedAt = Date.now();
  mkdirSync(dirname(outputPath), { recursive: true });
  let protocolResult: unknown;
  try {
    await checkIdentity();
    const envPath = resolvePrivateEnvPath(process.env);
    if (!existsSync(envPath)) throw new Error(`找不到正式私密配置：${envPath}`);
    const env = { ...process.env, ...dotenv.parse(readFileSync(envPath, "utf8")) };
    const firstAudio = await synthesizeAsrAudio(FIRST_UTTERANCE, env);
    const followUpAudio = await synthesizeAsrAudio(FOLLOW_UP_UTTERANCE, env);
    await checkIdentity();

    const voiceUrl = new URL("/api/voice", runtime.serviceUrl);
    voiceUrl.protocol = "ws:";
    const sessionId = `voice-search-followup-${randomUUID()}`;
    const result = await new Promise<{
      responseId: string;
      phases: Array<{ stage: string; responseId?: string; atMs: number }>;
      userTranscripts: Array<{ text: string; responseId?: string; atMs: number }>;
      assistantText: string;
      audioChunks: number;
      audioBytes: number;
      searchQuickMs: number;
      followUpTranscriptMs: number;
      responseEndMs: number;
      completedMs: number;
    }>((resolveResult, reject) => {
      const socket = new WebSocket(voiceUrl, { headers });
      const probeStartedAt = Date.now();
      const phases: Array<{ stage: string; responseId?: string; atMs: number }> = [];
      const userTranscripts: Array<{ text: string; responseId?: string; atMs: number }> = [];
      let settled = false;
      let responseId: string | undefined;
      let followUpSent = false;
      let playbackCompleteSent = false;
      let assistantText = "";
      let audioChunks = 0;
      let audioBytes = 0;
      let searchQuickMs = 0;
      let followUpTranscriptMs = 0;
      let responseEndMs = 0;
      const timeout = setTimeout(() => finish(() => reject(new Error("语音搜索催问探针超时"))), 120_000);
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        socket.terminate();
        callback();
      };
      const sendUtterance = (audio: string) => socket.send(JSON.stringify({
        type: "utterance", audio, sessionId, provider: "deepseek", sleepMode: false,
        contextRounds: 50, endedAt: Date.now(),
      }));

      socket.once("open", () => sendUtterance(firstAudio));
      socket.on("message", (raw) => {
        if (settled) return;
        try {
          const message = JSON.parse(raw.toString()) as Record<string, unknown>;
          const atMs = Date.now() - probeStartedAt;
          if (message.type === "error") throw new Error(String(message.message || "语音服务错误"));
          if (message.type === "interrupted" && message.responseId === responseId) {
            throw new Error("搜索催问错误取消了原响应");
          }
          if (message.type === "transcript" && message.role === "user" && message.final === true) {
            const text = String(message.text || "").trim();
            assert(text, "收到空用户转录");
            const transcriptResponseId = typeof message.responseId === "string" ? message.responseId : undefined;
            userTranscripts.push({ text, responseId: transcriptResponseId, atMs });
            if (!responseId) {
              responseId = assertString(transcriptResponseId, "首轮用户转录缺少 responseId");
              assert.match(text.replace(/[\s，。！？?]/gu, ""), /搜.*今天.*新闻/u, "首轮 ASR 未识别出新闻搜索请求");
            } else {
              assert.match(text.replace(/[\s，。！？?]/gu, ""), /查到.*吗?/u, "跟进 ASR 未识别出催问");
              assert.notEqual(transcriptResponseId, responseId, "跟进转录错误复用了原响应 ID");
              followUpTranscriptMs ||= atMs;
            }
          }
          if (message.type === "status" && typeof message.stage === "string") {
            const statusResponseId = typeof message.responseId === "string" ? message.responseId : undefined;
            phases.push({ stage: message.stage, responseId: statusResponseId, atMs });
            if (responseId && statusResponseId && statusResponseId !== responseId) {
              throw new Error("催问替换了原搜索 responseId");
            }
            if (message.stage === "search_quick" && !followUpSent) {
              assert.equal(statusResponseId, responseId, "search_quick 未绑定原响应");
              searchQuickMs = atMs;
              followUpSent = true;
              sendUtterance(followUpAudio);
            }
          }
          if (message.type === "audio") {
            assert.equal(message.responseId, responseId, "回答音频未绑定原响应");
            assert(!playbackCompleteSent, "response_end 后仍收到音频");
            const bytes = Buffer.from(assertString(message.audio, "收到空音频"), "base64").length;
            assert(bytes > 0, "收到空音频");
            audioChunks += 1;
            audioBytes += bytes;
          }
          if (message.type === "transcript" && message.role === "assistant" && message.final === false) {
            assert.equal(message.responseId, responseId, "回答文本未绑定原响应");
            assistantText = String(message.text || "").trim();
          }
          if (message.type === "response_end") {
            assert.equal(message.responseId, responseId, "response_end 未绑定原响应");
            assert(followUpSent && followUpTranscriptMs > 0, "原搜索在催问识别前结束");
            assert(assistantText && audioChunks > 0, "回答文本或音频不完整");
            assert(!playbackCompleteSent, "收到重复 response_end");
            responseEndMs = atMs;
            playbackCompleteSent = true;
            socket.send(JSON.stringify({ type: "playback_complete", responseId }));
          }
          if (message.type === "transcript" && message.role === "assistant" && message.final === true) {
            assert(playbackCompleteSent, "模拟 playback_complete 前收到最终转录");
            assert.equal(message.responseId, responseId, "最终回答未绑定原响应");
            finish(() => resolveResult({
              responseId: assertString(responseId, "缺少原响应 ID"), phases, userTranscripts,
              assistantText: String(message.text || assistantText).trim(), audioChunks, audioBytes,
              searchQuickMs, followUpTranscriptMs, responseEndMs, completedMs: atMs,
            }));
          }
        } catch (error) {
          finish(() => reject(error));
        }
      });
      socket.once("error", (error) => finish(() => reject(error)));
      socket.once("close", () => finish(() => reject(new Error("完整回执前语音连接已断开"))));
    });

    protocolResult = result;
    const diagnosticsResponse = await fetch(new URL("/api/diagnostics/latency?limit=100", runtime.serviceUrl), {
      headers, signal: AbortSignal.timeout(5_000),
    });
    assert(diagnosticsResponse.ok, `语音诊断读取失败：${diagnosticsResponse.status}`);
    const diagnostics = await diagnosticsResponse.json() as { entries?: Array<Record<string, unknown> & { responseId?: string; search?: SearchResult }> };
    const latency = diagnostics.entries?.find((entry) => entry.responseId === result.responseId);
    assert(latency, "找不到原响应的持久化耗时诊断");
    assert(latency.search?.started && !latency.search.failure && latency.search.toolUsage > 0, "原响应没有成功的真实搜索结果");
    assert(latency.search.sources.length > 0, "真实搜索结果没有来源");
    const report = {
      scope: "isolated-voice-search-followup",
      pass: true,
      at: new Date().toISOString(),
      runtime: { serviceUrl: runtime.serviceUrl, instanceToken: runtime.instanceToken, dataIdentity: runtime.dataIdentity, pid: runtime.pid },
      inputs: [FIRST_UTTERANCE, FOLLOW_UP_UTTERANCE],
      responseId: result.responseId,
      userTranscripts: result.userTranscripts,
      assistantText: result.assistantText,
      phases: result.phases,
      audio: { chunks: result.audioChunks, bytes: result.audioBytes },
      durationsMs: {
        synthesisAndProbe: Date.now() - startedAt, searchQuick: result.searchQuickMs,
        followUpTranscript: result.followUpTranscriptMs, responseEnd: result.responseEndMs, completed: result.completedMs,
      },
      search: latency.search,
      latency,
      playbackAcceptance: "protocol-simulated",
      physicalPlaybackVerified: false,
    };
    writeFileSync(outputPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ pass: true, outputPath, responseId: result.responseId, sources: latency.search.sources.length, durationsMs: report.durationsMs }));
  } catch (error) {
    writeFileSync(outputPath, JSON.stringify({
      scope: "isolated-voice-search-followup", pass: false, at: new Date().toISOString(),
      playbackAcceptance: "protocol-simulated", physicalPlaybackVerified: false,
      protocolResult,
      error: error instanceof Error ? error.message : String(error),
    }, null, 2));
    throw error;
  }
}

function assertString(value: unknown, message: string): string {
  assert(typeof value === "string" && value.length > 0, message);
  return value;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
