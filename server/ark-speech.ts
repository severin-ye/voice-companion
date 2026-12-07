import { usageErrorCode, startUsageCall, type UsageCallResult } from './usage.js';
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import WebSocket, { type RawData } from "ws";
import { serializeAsrContext, type AsrHints } from './asr-context.js';

const DEFAULT_TTS_URL =
  "https://openspeech.bytedance.com/api/v3/tts/unidirectional";
const DEFAULT_ASR_URL =
  "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream";

export function describeSpeechError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/response:\s*401|Invalid X-Api-Key/i.test(message)) {
    return "当前 Ark Key 不能调用豆包语音；请填写豆包语音新版控制台的 API Key";
  }
  if (/response:\s*403|requested resource not granted|45000030/i.test(message)) {
    return "豆包语音 API Key 已识别，但请求的语音资源尚未在同一项目开通";
  }
  return message;
}

export type TtsRequest = {
  url: string;
  headers: Record<string, string>;
  body: string;
};

export function buildTtsRequest(input: {
  apiKey: string;
  text: string;
  voiceContext?: string;
  speaker: string;
  resourceId?: string;
  url?: string;
}): TtsRequest {
  return {
    url: input.url || DEFAULT_TTS_URL,
    headers: {
      "Content-Type": "application/json",
      "X-Api-Key": input.apiKey,
      "X-Api-Resource-Id": input.resourceId || "seed-tts-2.0",
    },
    body: JSON.stringify({
      req_params: {
        text: input.text,
        ...(input.voiceContext?.trim()
          ? { context_texts: [input.voiceContext.trim()] }
          : {}),
        speaker: input.speaker,
        audio_params: { format: "pcm", sample_rate: 24_000 },
      },
    }),
  };
}

export function splitConcatenatedJsonObjects(value: string): string[] {
  const objects: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(value.slice(start, index + 1));
        start = -1;
      }
    }
  }
  return objects;
}

export function collectTtsAudio(responseText: string): Buffer {
  const chunks: Buffer[] = [];
  for (const objectText of splitConcatenatedJsonObjects(responseText)) {
    const chunk = JSON.parse(objectText) as {
      code: number;
      data?: string;
      message?: string;
    };
    if (chunk.code === 0 && chunk.data) chunks.push(Buffer.from(chunk.data, "base64"));
    else if (chunk.code !== 0 && chunk.code !== 20_000_000) {
      if (chunk.code === 45_000_010) {
        throw new Error(
          "当前 Ark Key 不能调用豆包语音；请填写豆包语音新版控制台的 API Key",
        );
      }
      if (chunk.code === 45_000_030) {
        throw new Error(
          "豆包语音 API Key 已识别，但请求的语音资源尚未在同一项目开通",
        );
      }
      throw new Error(`豆包语音合成失败（${chunk.code}）：${chunk.message || "未知错误"}`);
    }
  }
  if (!chunks.length) throw new Error("豆包语音合成没有返回音频");
  return Buffer.concat(chunks);
}

function takeCompleteJsonObjects(value: string): { objects: string[]; rest: string } {
  const objects: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  let consumed = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(value.slice(start, index + 1));
        consumed = index + 1;
        start = -1;
      }
    }
  }
  return { objects, rest: value.slice(consumed) };
}

function parseTtsChunk(objectText: string): Buffer | undefined {
  const chunk = JSON.parse(objectText) as {
    code: number;
    data?: string;
    message?: string;
  };
  if (chunk.code === 0 && chunk.data) return Buffer.from(chunk.data, "base64");
  if (chunk.code === 0 || chunk.code === 20_000_000) return undefined;
  if (chunk.code === 45_000_010) {
    throw new Error(
      "当前 Ark Key 不能调用豆包语音；请填写豆包语音新版控制台的 API Key",
    );
  }
  if (chunk.code === 45_000_030) {
    throw new Error(
      "豆包语音 API Key 已识别，但请求的语音资源尚未在同一项目开通",
    );
  }
  throw new Error(`豆包语音合成失败（${chunk.code}）：${chunk.message || "未知错误"}`);
}

export async function* streamTtsAudio(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let emitted = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const next = await reader.read();
      pending += decoder.decode(next.value, { stream: !next.done });
      const parsed = takeCompleteJsonObjects(pending);
      pending = parsed.rest;
      for (const objectText of parsed.objects) {
        signal?.throwIfAborted();
        const audio = parseTtsChunk(objectText);
        if (!audio?.length) continue;
        emitted = true;
        yield audio;
      }
      if (next.done) break;
    }
  } finally {
    if (signal?.aborted) await reader.cancel(signal.reason).catch(() => undefined);
    reader.releaseLock();
  }
  if (!emitted) throw new Error("豆包语音合成没有返回音频");
}

export async function* synthesizeSpeechStream(input: {
  apiKey: string;
  text: string;
  voiceContext?: string;
  speaker: string;
  resourceId?: string;
  url?: string;
  signal?: AbortSignal;
}): AsyncGenerator<Buffer> {
  const request = buildTtsRequest(input);
  input.signal?.throwIfAborted();
  const call = startUsageCall({ provider: 'doubao', service: 'tts', model: input.resourceId || 'seed-tts-2.0', voice: input.speaker, inputChars: Array.from(input.text).length, endpointHost: new URL(request.url).hostname });
  const observed: UsageCallResult = { status: 'cancelled', measurement: 'missing' };
  let outputBytes = 0;
  try {
    const response = await fetch(request.url, {
      method: "POST", headers: request.headers, body: request.body, signal: input.signal,
    });
    observed.httpStatus = response.status;
    observed.requestId = response.headers.get('x-request-id') || response.headers.get('x-tt-logid') || undefined;
    if (!response.ok) {
      const responseText = await response.text();
      throw new Error(`豆包语音合成连接失败（${response.status}）：${responseText.slice(0, 300)}`);
    }
    if (!response.body) throw new Error("豆包语音合成没有返回流式音频");
    for await (const audio of streamTtsAudio(response.body, input.signal)) { outputBytes += audio.length; yield audio; }
    observed.status = 'success';
  } catch (error) { observed.status = input.signal?.aborted ? 'cancelled' : 'error'; observed.errorCode=usageErrorCode(error,input.signal,observed.httpStatus); throw error; }
  finally {
    if (outputBytes) { observed.usage = { outputBytes, outputAudioMs: outputBytes / 48 }; observed.measurement = 'local'; }
    call.finish(observed);
  }
}

export async function synthesizeSpeech(input: {
  apiKey: string;
  text: string;
  speaker: string;
  resourceId?: string;
  url?: string;
  signal?: AbortSignal;
}): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of synthesizeSpeechStream(input)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function buildAsrFrame(
  messageType: number,
  sequence: number,
  payload: Buffer,
  last: boolean,
): Buffer {
  const compressed = gzipSync(payload);
  const frame = Buffer.alloc(12 + compressed.length);
  frame[0] = 0x11;
  frame[1] = (messageType << 4) | (last ? 0x03 : 0x01);
  frame[2] = 0x11;
  frame[3] = 0x00;
  frame.writeInt32BE(last ? -Math.abs(sequence) : sequence, 4);
  frame.writeUInt32BE(compressed.length, 8);
  compressed.copy(frame, 12);
  return frame;
}

export function buildAsrInitialFrame(sequence = 1, hints: AsrHints = {}, url?: string): Buffer {
  const context = serializeAsrContext(hints, url);
  const payload = Buffer.from(
    JSON.stringify({
      user: { uid: "sumoer" },
      audio: { format: "pcm", codec: "raw", rate: 16_000, bits: 16, channel: 1 },
      request: {
        ...(context ? { corpus: { context } } : {}),
        model_name: "bigmodel",
        enable_itn: true,
        enable_punc: true,
        enable_ddc: true,
        show_utterances: true,
        enable_nonstream: false,
      },
    }),
    "utf8",
  );
  return buildAsrFrame(0x01, sequence, payload, false);
}

export function buildAsrAudioFrame(
  sequence: number,
  pcm: Buffer,
  last = false,
): Buffer {
  return buildAsrFrame(0x02, sequence, pcm, last);
}

export type AsrResponse = {
  code: number;
  sequence?: number;
  last: boolean;
  text: string;
  payload?: unknown;
};

export function mergeAsrTranscript(currentValue: string, updateValue: string): string {
  const current = currentValue.trim();
  const update = updateValue.trim();
  if (!current) return update;
  if (!update || current === update) return current;
  if (update.startsWith(current)) return update;
  if (current.startsWith(update)) return current;

  let overlap = Math.min(current.length, update.length);
  while (overlap > 0 && current.slice(-overlap) !== update.slice(0, overlap)) overlap -= 1;
  const suffix = update.slice(overlap);
  if (!suffix) return current;
  const separator = overlap === 0 && /[A-Za-z0-9]$/.test(current) && /^[A-Za-z0-9]/.test(suffix)
    ? " "
    : "";
  return `${current}${separator}${suffix}`;
}

export function parseAsrResponse(data: Buffer): AsrResponse {
  const headerSize = (data[0] & 0x0f) * 4;
  const messageType = data[1] >> 4;
  const flags = data[1] & 0x0f;
  const serialization = data[2] >> 4;
  const compression = data[2] & 0x0f;
  let offset = headerSize;
  let sequence: number | undefined;
  if (flags & 0x01) {
    sequence = data.readInt32BE(offset);
    offset += 4;
  }
  if (flags & 0x04) offset += 4;
  let code = 0;
  let size = 0;
  if (messageType === 0x09) {
    size = data.readUInt32BE(offset);
    offset += 4;
  } else if (messageType === 0x0f) {
    code = data.readInt32BE(offset);
    size = data.readUInt32BE(offset + 4);
    offset += 8;
  }
  let payloadBytes = data.subarray(offset, offset + size);
  if (compression === 0x01 && payloadBytes.length) payloadBytes = gunzipSync(payloadBytes);
  let payload: any;
  if (serialization === 0x01 && payloadBytes.length) {
    payload = JSON.parse(payloadBytes.toString("utf8"));
  }
  const results = Array.isArray(payload?.result) ? payload.result : [payload?.result];
  const text = results
    .map((result: any) => {
      const utterances = Array.isArray(result?.utterances)
        ? result.utterances.map((utterance: any) => utterance?.text || "").filter(Boolean).join("")
        : "";
      return utterances || result?.text || "";
    })
    .filter(Boolean)
    .join("");
  return { code, sequence, last: Boolean(flags & 0x02), text, payload };
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

export async function transcribePcm(input: {
  apiKey: string;
  pcm: Buffer;
  resourceId?: string;
  url?: string;
  signal?: AbortSignal;
  hints?: AsrHints;
}): Promise<string> {
  input.signal?.throwIfAborted();
  if (!input.pcm.length) return "";
  const requestId = randomUUID();
  const call = startUsageCall({ provider: 'doubao', service: 'asr', model: input.resourceId || 'volc.seedasr.sauc.duration', inputAudioMs: input.pcm.length / 32, endpointHost: new URL(input.url || DEFAULT_ASR_URL).hostname });
  const observed: UsageCallResult = { status: 'error', measurement: 'missing', requestId };
  let sentBytes = 0;
  try {
    const socket = new WebSocket(input.url || DEFAULT_ASR_URL, {
      headers: {
        "X-Api-Key": input.apiKey,
        "X-Api-Resource-Id": input.resourceId || "volc.seedasr.sauc.duration",
        "X-Api-Request-Id": requestId,
        "X-Api-Sequence": "-1",
      },
    });

    const result = await new Promise<string>((resolve, reject) => {
      let settled = false;
      let audioSent = false;
      let accumulatedText = "";
      const timeout = setTimeout(() => {
        finish(() => reject(new Error("豆包语音识别超时")));
      }, 30_000);

      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        input.signal?.removeEventListener("abort", abort);
        socket.terminate();
        callback();
      };
      const abort = () => finish(() => reject(input.signal?.reason || new DOMException("已取消", "AbortError")));
      input.signal?.addEventListener("abort", abort, { once: true });
      socket.once("close", () => finish(() => reject(new Error("识别完成前连接已关闭"))));
      socket.once("open", () => socket.send(buildAsrInitialFrame(1, input.hints, input.url)));
      socket.on("message", (raw) => {
        if (settled) return;
        try {
          const response = parseAsrResponse(rawDataToBuffer(raw));
          if (response.code) {
            finish(() => reject(new Error(`豆包语音识别失败（${response.code}）`)));
            return;
          }
          if (response.text) accumulatedText = mergeAsrTranscript(accumulatedText, response.text);
          if (!audioSent) {
            audioSent = true;
            const segmentBytes = 6_400;
            const segments: Buffer[] = [];
            for (let offset = 0; offset < input.pcm.length; offset += segmentBytes) {
              segments.push(input.pcm.subarray(offset, offset + segmentBytes));
            }
            segments.forEach((segment, index) => {
              socket.send(buildAsrAudioFrame(index + 2, segment, index === segments.length - 1), error => {
                if (error) finish(() => reject(error));
                else sentBytes += segment.length;
              });
            });
          } else if (response.last) {
            finish(() => resolve(accumulatedText.trim()));
          }
        } catch (error) {
          finish(() => reject(error));
        }
      });
      socket.once("error", (error) => finish(() => reject(error)));
      if (input.signal?.aborted) abort();
    });
    observed.status = 'success';
    return result;
  } catch (error) { observed.status = input.signal?.aborted ? 'cancelled' : 'error'; observed.errorCode=usageErrorCode(error,input.signal,observed.httpStatus); throw error; }
  finally {
    if (sentBytes) { observed.usage = { inputAudioMs: sentBytes / 32 }; observed.measurement = 'local'; }
    call.finish(observed);
  }
}
