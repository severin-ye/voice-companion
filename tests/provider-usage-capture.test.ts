import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { gzipSync } from 'node:zlib';
const capture = vi.hoisted(() => ({ calls: [] as { input: any; result?: any }[] }));
vi.mock('../server/usage.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../server/usage.js')>()),
  startUsageCall(input: any) { const call = { input } as any; capture.calls.push(call); return { id: 'test', finish(result: any) { call.result ??= result; } }; },
  withUsageContext(_context: any, fn: any) { return fn(); },
}));
import { deepseekJson, streamDeepseekAnswer, searchOfficial } from '../server/deepseek-tools.js';
import { ArkMultimodalEmbeddings } from '../server/ark-embedder.js';
import { synthesizeSpeech, synthesizeSpeechStream, transcribePcm } from '../server/ark-speech.js';
import { synthesizeBreezeSpeechStream } from '../server/breeze-speech.js';
import { synthesizeCosyVoiceSpeechStream } from '../server/cosyvoice-speech.js';
const signal = () => new AbortController().signal;
const servers: WebSocketServer[] = [];
afterEach(async () => { vi.unstubAllGlobals(); capture.calls.length = 0; for (const server of servers.splice(0)) { for (const socket of server.clients) socket.terminate(); await new Promise<void>(r => server.close(() => r())); } });
const collect = async (stream: AsyncIterable<Buffer>) => { for await (const _ of stream) { /* consume */ } };
async function wsFixture(handle: (socket: any, data: Buffer) => void) {
 const server = new WebSocketServer({ host: '127.0.0.1', port: 0 }); servers.push(server);
 await new Promise<void>(r => server.once('listening', r)); server.on('connection', s => s.on('message', data => handle(s, Buffer.from(data as any))));
 return `ws://127.0.0.1:${(server.address() as any).port}`;
}
it('captures JSON provider usage, cache and reasoning without adding them twice', async () => {
 vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 'response-id', usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40, completion_tokens_details: { reasoning_tokens: 12 } } }, { headers: { 'x-request-id': 'request-id' } })));
 await deepseekJson('https://api.deepseek.com/chat/completions', 'secret', { model: 'deepseek-v4-flash', messages: [{ content: 'private' }], max_tokens: 10 }, signal());
 expect(capture.calls).toHaveLength(1); expect(capture.calls[0]).toMatchObject({ input: { provider: 'deepseek', service: 'chat', inputChars: 32, thinking: 'disabled', maxTokens: 10 }, result: { status: 'success', requestId: 'request-id', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheHitTokens: 60, cacheMissTokens: 40, reasoningTokens: 12 }, measurement: 'provider' } });
 expect(JSON.stringify(capture.calls)).not.toContain('private');
});
it('requests and captures the SSE final empty-choice usage block', async () => {
 const fetcher = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\ndata: [DONE]\n\n'));
 vi.stubGlobal('fetch', fetcher); expect(await streamDeepseekAnswer('https://api.deepseek.com/chat/completions', 'k', { model: 'm', stream_options: { other: true } }, signal(), () => {})).toBe('ok');
 expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string).stream_options).toEqual({ other: true, include_usage: true });
 expect(capture.calls[0].result).toMatchObject({ status: 'success', finishReason: 'stop', usage: { totalTokens: 6 } });
});
it('preserves SSE observed usage on downstream refusal and leaves truncated unknown usage missing', async () => {
 vi.stubGlobal('fetch', vi.fn(async () => new Response('data: {"choices":[{"delta":{},"finish_reason":"content_filter"}],"usage":{"prompt_tokens":8,"completion_tokens":1}}\n\n')));
 await expect(streamDeepseekAnswer('https://api.deepseek.com/chat/completions', 'k', {}, signal(), () => {})).rejects.toThrow();
 expect(capture.calls[0].result).toMatchObject({ status: 'error', finishReason: 'content_filter', usage: { inputTokens: 8, outputTokens: 1 } });
 capture.calls.length = 0;
 vi.stubGlobal('fetch', vi.fn(async () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')));
 await expect(streamDeepseekAnswer('https://api.deepseek.com/chat/completions', 'k', {}, signal(), () => {})).rejects.toThrow('提前结束');
 expect(capture.calls[0].result).toMatchObject({ status: 'error', measurement: 'missing' }); expect(capture.calls[0].result.usage).toBeUndefined();
});
it('makes no request record for already aborted calls or invalid local speech options', async () => {
 const abort = AbortSignal.abort(); const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
 await expect(deepseekJson('https://api.deepseek.com', 'k', {}, abort)).rejects.toBeDefined();
 await expect(collect(synthesizeSpeechStream({ apiKey: 'k', speaker: 'v', text: 'a', signal: abort }))).rejects.toBeDefined();
 await expect(collect(synthesizeBreezeSpeechStream({ apiKey: 'k', voiceId: 'v', text: 'a', signal: abort }))).rejects.toBeDefined();
 await expect(collect(synthesizeCosyVoiceSpeechStream({ apiKey: 'k', text: 'a', signal: abort }))).rejects.toBeDefined();
 await expect(collect(synthesizeCosyVoiceSpeechStream({ apiKey: '', text: 'a' }))).rejects.toBeDefined();
 await expect(transcribePcm({ apiKey: 'k', pcm: Buffer.alloc(32), signal: abort })).rejects.toBeDefined();
 expect(fetcher).not.toHaveBeenCalled(); expect(capture.calls).toHaveLength(0);
});
it('records in-flight DeepSeek cancellation with missing usage instead of free tokens', async () => {
 const controller = new AbortController(); vi.stubGlobal('fetch', vi.fn(async () => { controller.abort(); throw controller.signal.reason; }));
 await expect(deepseekJson('https://api.deepseek.com', 'k', {}, controller.signal)).rejects.toBeDefined();
 expect(capture.calls[0].result).toMatchObject({ status: 'cancelled', measurement: 'missing' }); expect(capture.calls[0].result.usage).toBeUndefined();
});
it('counts each tool request once and leaves failed unknown units missing', async () => {
 vi.stubGlobal('fetch', vi.fn(async () => Response.json({ results: [] }))); await searchOfficial('k', 'query', 1, signal());
 expect(capture.calls).toHaveLength(1); expect(capture.calls[0]).toMatchObject({ input: { service: 'search' }, result: { usage: { requests: 1 }, measurement: 'local' } });
 capture.calls.length = 0; vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('private upstream'); }));
 await expect(deepseekJson('https://api.deepseek.com/chat/completions', 'k', {}, signal())).rejects.toThrow();
 expect(capture.calls[0].result).toMatchObject({ status: 'error', measurement: 'missing' }); expect(capture.calls[0].result.usage).toBeUndefined();
});
it('captures embedding tokens and one event per text', async () => {
 vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: { embedding: [1, 2] }, usage: { prompt_tokens: 7, total_tokens: 7 } })));
 await new ArkMultimodalEmbeddings('k', 'embed').embedDocuments(['a', 'bb']); expect(capture.calls).toHaveLength(2);
 expect(capture.calls[1]).toMatchObject({ input: { provider: 'ark', service: 'embedding', inputChars: 2 }, result: { usage: { inputTokens: 7, totalTokens: 7 } } });
});
it('measures Doubao PCM once through the convenience entry and marks generator return cancelled', async () => {
 vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 0, data: Buffer.alloc(48).toString('base64') }))));
 await synthesizeSpeech({ apiKey: 'k', speaker: 'v', text: '😀a' }); expect(capture.calls).toHaveLength(1);
 expect(capture.calls[0]).toMatchObject({ input: { inputChars: 2 }, result: { status: 'success', usage: { outputBytes: 48, outputAudioMs: 1 }, measurement: 'local' } });
 capture.calls.length = 0; const stream = synthesizeSpeechStream({ apiKey: 'k', speaker: 'v', text: 'a' }); await stream.next(); await stream.return(undefined);
 expect(capture.calls[0].result).toMatchObject({ status: 'cancelled', usage: { outputBytes: 48 } });
});
it('captures Breeze bytes received and cancellation without inventing zero on HTTP errors', async () => {
 vi.stubGlobal('fetch', vi.fn(async () => new Response(Buffer.alloc(48), { headers: { 'content-type': 'audio/pcm' } })));
 const options = { apiKey: 'k', text: '😀', voiceId: 'v' }; await collect(synthesizeBreezeSpeechStream(options));
 expect(capture.calls[0]).toMatchObject({ input: { provider: 'breeze', inputChars: 1 }, result: { status: 'success', usage: { outputAudioMs: 1, outputBytes: 48 } } });
 capture.calls.length = 0; const stream = synthesizeBreezeSpeechStream(options); await stream.next(); await stream.return(undefined); expect(capture.calls[0].result.status).toBe('cancelled');
 capture.calls.length = 0; vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 }))); await expect(collect(synthesizeBreezeSpeechStream(options))).rejects.toThrow();
 expect(capture.calls[0].result).toMatchObject({ status: 'error', httpStatus: 403, measurement: 'missing' }); expect(capture.calls[0].result.usage?.outputBytes).toBeUndefined();
});
it('keeps observed CosyVoice audio on early consumer return and ASR abort before PCM unknown', async () => {
 const url = await wsFixture((s, raw) => { const m = JSON.parse(raw.toString()); if (m.header.action === 'run-task') s.send(JSON.stringify({ header: { task_id: m.header.task_id, event: 'task-started' } })); if (m.header.action === 'finish-task') s.send(Buffer.alloc(48)); });
 const stream = synthesizeCosyVoiceSpeechStream({ apiKey: 'k', text: 'a', url }); await stream.next(); await stream.return(undefined);
 expect(capture.calls[0].result).toMatchObject({ status: 'cancelled', usage: { outputBytes: 48 }, measurement: 'local' });
 capture.calls.length = 0;
 const controller = new AbortController(); const asrUrl = await wsFixture(() => controller.abort());
 await expect(transcribePcm({ apiKey: 'k', pcm: Buffer.alloc(320), url: asrUrl, signal: controller.signal })).rejects.toBeDefined();
 expect(capture.calls[0].result).toMatchObject({ status: 'cancelled', measurement: 'missing' }); expect(capture.calls[0].result.usage).toBeUndefined();
});
it('captures CosyVoice received PCM and ASR sent PCM at native socket entries', async () => {
 const url = await wsFixture((s, raw) => { const msg = JSON.parse(raw.toString()); if (msg.header.action === 'run-task') s.send(JSON.stringify({ header: { task_id: msg.header.task_id, event: 'task-started' } })); if (msg.header.action === 'finish-task') { s.send(Buffer.alloc(48)); s.send(JSON.stringify({ header: { task_id: msg.header.task_id, event: 'task-finished' } })); } });
 await collect(synthesizeCosyVoiceSpeechStream({ apiKey: 'k', text: '😀', url })); expect(capture.calls[0]).toMatchObject({ input: { provider: 'cosyvoice', inputChars: 1 }, result: { status: 'success', usage: { outputBytes: 48, outputAudioMs: 1 } } });
 capture.calls.length = 0;
 const asrUrl = await wsFixture((s, raw) => { const audio = raw[1] >> 4 === 2; const payload = gzipSync(Buffer.from(JSON.stringify({ result: { text: audio ? 'ok' : '' } }))); const frame = Buffer.alloc(12 + payload.length); frame.set([0x11, audio ? 0x93 : 0x91, 0x11, 0]); frame.writeInt32BE(audio ? -2 : 1, 4); frame.writeUInt32BE(payload.length, 8); payload.copy(frame, 12); s.send(frame); });
 expect(await transcribePcm({ apiKey: 'k', pcm: Buffer.alloc(320), url: asrUrl })).toBe('ok'); expect(capture.calls[0]).toMatchObject({ input: { provider: 'doubao', service: 'asr', inputAudioMs: 10 }, result: { status: 'success', usage: { inputAudioMs: 10 }, measurement: 'local' } });
 capture.calls.length = 0; await transcribePcm({ apiKey: 'k', pcm: Buffer.alloc(0) }); expect(capture.calls).toHaveLength(0);
});
