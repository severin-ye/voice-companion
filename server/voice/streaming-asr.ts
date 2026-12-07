import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { buildAsrInitialFrame, buildAsrAudioFrame, parseAsrResponse, type transcribePcm } from '../ark-speech.js';
import { startUsageCall, usageErrorCode } from '../usage.js';

export type StreamingRecognition = {
  result: Promise<string>;
  write(audio: Buffer): void;
  end(): void;
  cancel(): void;
};

/** One provider connection per utterance. Final transcript replaces revised partials. */
export function startStreamingRecognition(input: Omit<Parameters<typeof transcribePcm>[0], 'pcm'>): StreamingRecognition {
  input.signal?.throwIfAborted();
  const url = input.url || 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async';
  if (!['ws:', 'wss:'].includes(new URL(url).protocol)) throw new Error('语音识别地址必须使用 ws 或 wss');
  const requestId = randomUUID();
  const call = startUsageCall({ provider: 'doubao', service: 'asr', model: input.resourceId || 'volc.seedasr.sauc.duration',
    endpointHost: new URL(url).hostname, inputAudioMs: 16 * 1024 * 1024 / 32 });
  let ws: WebSocket;
  try { ws = new WebSocket(url, { handshakeTimeout: 10000, headers: {
    'X-Api-Key': input.apiKey, 'X-Api-Resource-Id': input.resourceId || 'volc.seedasr.sauc.duration',
    'X-Api-Request-Id': requestId, 'X-Api-Sequence': '-1',
  } }); } catch (error) {
    call.finish({ requestId, status:'error', measurement:'missing', errorCode:'invalid_configuration' });
    throw error;
  }
  let resolve!: (text: string) => void, reject!: (error: Error) => void;
  const result = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
  // Recording may continue before the caller starts awaiting final recognition.
  void result.catch(() => undefined);
  let ready = false, ended = false, settled = false, sending = false, finalSent = false;
  let sequence = 2, receivedBytes = 0, sentBytes = 0, transcript = '';
  const pending: Buffer[] = [];
  let timer: ReturnType<typeof setTimeout>;
  const finish = (error?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', abort);
    pending.length = 0;
    ws.terminate();
    try { call.finish({ requestId, status: error ? (error.name === 'AbortError' ? 'cancelled' : 'error') : 'success',
      measurement: sentBytes ? 'local' : 'missing', usage: sentBytes ? { inputAudioMs: sentBytes / 32 } : undefined,
      errorCode: error ? usageErrorCode(error, input.signal) : undefined }); }
    catch (receiptError) { reject(receiptError instanceof Error ? receiptError : new Error('语音费用回执保存失败')); return; }
    if (error) reject(error); else resolve(transcript.trim());
  };
  const resetTimer = () => { clearTimeout(timer); timer = setTimeout(() => finish(new Error('豆包流式语音识别超时')), 30000); timer.unref(); };
  const abort = () => finish(new DOMException('语音识别已取消', 'AbortError'));
  const pump = () => {
    if (!ready || settled || sending || finalSent) return;
    const chunk = pending.shift();
    if (!chunk && !ended) return;
    const last = !chunk;
    if (last) finalSent = true;
    sending = true;
    ws.send(buildAsrAudioFrame(sequence++, chunk || Buffer.alloc(0), last), error => {
      sending = false;
      if (error) { finish(error); return; }
      sentBytes += chunk?.length || 0;
      pump();
    });
  };
  ws.once('open', () => ws.send(buildAsrInitialFrame(1, input.hints, url), error => { if (error) finish(error); }));
  ws.on('message', raw => {
    if (settled) return;
    try {
      const bytes = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
      const reply = parseAsrResponse(bytes);
      if (reply.code) throw new Error(`豆包语音识别失败（${reply.code}）`);
      if (reply.text) transcript = reply.text; // async endpoint sends revised cumulative hypotheses
      ready = true;
      if (reply.last) {
        if (!finalSent) throw new Error('语音识别在输入结束前意外终止');
        finish();
      } else pump();
    } catch (error) { finish(error instanceof Error ? error : new Error('语音识别响应无效')); }
  });
  ws.once('error', error => finish(error));
  ws.once('close', () => { if (!settled) finish(new Error('识别完成前连接已关闭')); });
  input.signal?.addEventListener('abort', abort, { once: true });
  resetTimer();
  if (input.signal?.aborted) abort();
  return {
    result,
    write(audio) {
      if (ended) throw new Error('语音输入已经结束');
      if (settled) return; // final caller observes the original connection failure
      receivedBytes += audio.length;
      if (!audio.length || audio.length % 2 || receivedBytes > 16 * 1024 * 1024) {
        finish(new Error('语音数据无效或过长，请分段重试')); return;
      }
      for (let offset = 0; offset < audio.length; offset += 6400) pending.push(Buffer.from(audio.subarray(offset, offset + 6400)));
      resetTimer();
      pump();
    },
    end() { if (!ended && !settled) { ended = true; resetTimer(); pump(); } },
    cancel: abort,
  };
}
