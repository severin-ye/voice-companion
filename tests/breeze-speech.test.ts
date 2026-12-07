import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { buildBreezeTtsRequest, synthesizeBreezeSpeechStream } from '../server/breeze-speech.js';

const options = { apiKey: 'private-test-key', text: '你好', voiceId: 'voice/id' };
const collect = async (input = options) => {
  const chunks: Buffer[] = [];
  for await (const chunk of synthesizeBreezeSpeechStream(input)) chunks.push(chunk);
  return Buffer.concat(chunks);
};
function controlled() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; }, cancel });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': 'audio/pcm' } })));
  return { body, controller, cancel };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('Breeze streaming PCM', () => {
  it('builds the official request with independent instructions', () => {
    const request = buildBreezeTtsRequest({ ...options, voiceContext: '温柔自然' });
    expect(request.url).toBe('https://api.breeze.blue/v1/text-to-speech/voice%2Fid/stream?output_format=pcm');
    expect(request.headers['xi-api-key']).toBe(options.apiKey);
    expect(request.body).toEqual({ text: '你好', model_id: 'breeze-tts-2', language_code: 'zh', instructions: '温柔自然' });
    expect(new URL(buildBreezeTtsRequest({ ...options, url: 'http://localhost/stream?output_format=mp3&x=1' }).url).searchParams.get('output_format')).toBe('pcm');
  });
  it.each(['apiKey', 'text', 'voiceId'] as const)('rejects blank %s before network', async key => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    await expect(collect({ ...options, [key]: '  ' })).rejects.toThrow(/Breeze/);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('yields before completion and carries odd byte boundaries', async () => {
    const { controller } = controlled();
    const stream = synthesizeBreezeSpeechStream(options);
    controller.enqueue(Uint8Array.of(1, 2, 3));
    expect((await stream.next()).value).toEqual(Buffer.from([1, 2]));
    controller.enqueue(Uint8Array.of(4, 5, 6)); controller.close();
    expect((await stream.next()).value).toEqual(Buffer.from([3, 4, 5, 6]));
    expect((await stream.next()).done).toBe(true);
  });
  it('rejects a final odd byte and releases its reader', async () => {
    const { controller, body } = controlled(); controller.enqueue(Uint8Array.of(1)); controller.close();
    await expect(collect()).rejects.toThrow(/odd|unaligned/i); expect(body.locked).toBe(false);
  });
  it.each([401, 403, 429, 500])('reports Breeze HTTP %s and redacts credentials', async status => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('problem ' + options.apiKey, { status })));
    const error = await collect().then(()=>{throw new Error('Expected rejection')},e=>e as Error);
    expect(error.message).toMatch(new RegExp(`Breeze.*${status}`));
    expect(error.message).not.toContain(options.apiKey);
  });
  it.each(['audio/mpeg', 'audio/wav', 'application/json', 'application/octet-stream', ''])('rejects non PCM content type %s', async type => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2]), { headers: { 'content-type': type } })));
    await expect(collect()).rejects.toThrow(/PCM/);
  });
  it('rejects empty success', async () => {
    const { controller } = controlled(); controller.close();
    await expect(collect()).rejects.toThrow(/empty/i);
  });
  it('aborts a pending read immediately and cancels/releases the reader', async () => {
    const { body, cancel } = controlled(); const abort = new AbortController();
    const stream = synthesizeBreezeSpeechStream({ ...options, signal: abort.signal });
    const next = stream.next(); await new Promise(resolve => setTimeout(resolve, 0));
    abort.abort(); await expect(next).rejects.toThrow(/abort/i);
    expect(cancel).toHaveBeenCalledOnce(); expect(body.locked).toBe(false);
  });
  it('cancels/releases on consumer return', async () => {
    const { body, controller, cancel } = controlled(); controller.enqueue(Uint8Array.of(1, 2));
    const stream = synthesizeBreezeSpeechStream(options); await stream.next(); await stream.return(undefined);
    expect(cancel).toHaveBeenCalledOnce(); expect(body.locked).toBe(false);
  });
  it('does not yield buffered audio after abort', async () => {
    const { controller, body } = controlled(); const abort = new AbortController();
    controller.enqueue(Uint8Array.of(1, 2));
    const stream = synthesizeBreezeSpeechStream({ ...options, signal: abort.signal });
    await stream.next(); controller.enqueue(Uint8Array.of(3, 4)); abort.abort();
    await expect(stream.next()).rejects.toThrow(/abort/i); expect(body.locked).toBe(false);
  });
  it('times out idle reads and releases resources', async () => {
    const { body, cancel } = controlled();
    const stream = synthesizeBreezeSpeechStream({ ...options, networkTimeoutMs: 15 });
    await expect(stream.next()).rejects.toThrow(/Breeze.*timed out/i);
    expect(cancel).toHaveBeenCalledOnce(); expect(body.locked).toBe(false);
  });
  it('times out pending headers even if fetch does not settle', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    await expect(synthesizeBreezeSpeechStream({ ...options, networkTimeoutMs: 15 }).next()).rejects.toThrow(/timed out/i);
  });
  it('aborts pending headers immediately', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    const abort = new AbortController();
    const result = synthesizeBreezeSpeechStream({ ...options, signal: abort.signal }).next();
    abort.abort();
    await expect(result).rejects.toThrow(/Breeze.*aborted/i);
  });
  it('limits error bodies and cancels an unfinished error stream', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(10_000).fill(65)); }, cancel });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 403 })));
    const error = await collect().then(()=>{throw new Error('Expected rejection')},e=>e as Error);
    expect(error.message.length).toBeLessThan(4200);
    expect(cancel).toHaveBeenCalledOnce(); expect(body.locked).toBe(false);
  });
  it('redacts fetch failure details', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error(options.apiKey); }));
    await expect(collect()).rejects.toThrow('Breeze TTS: [redacted]');
  });
  it('streams from a local HTTP endpoint before the response ends', async () => {
    let finish: (() => void) | undefined;
    let received: unknown;
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      received = { url: request.url, key: request.headers['xi-api-key'], body: JSON.parse(Buffer.concat(chunks).toString()) };
      response.writeHead(200, { 'content-type': 'audio/pcm' });
      response.write(Buffer.from([1, 2]));
      finish = () => response.end(Buffer.from([3, 4]));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing local address');
    const stream = synthesizeBreezeSpeechStream({ ...options, url: `http://127.0.0.1:${address.port}/stream`, networkTimeoutMs: 1000 });
    try {
      expect((await stream.next()).value).toEqual(Buffer.from([1, 2]));
      expect(received).toEqual({ url: '/stream?output_format=pcm', key: options.apiKey, body: { text: options.text, model_id: 'breeze-tts-2', language_code: 'zh' } });
      expect(finish).toBeTypeOf('function'); finish!();
      expect((await stream.next()).value).toEqual(Buffer.from([3, 4]));
      expect((await stream.next()).done).toBe(true);
    } finally {
      await stream.return(undefined);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it('does not charge a downstream pause as network idle time', async () => {
    const { controller } = controlled(); controller.enqueue(Uint8Array.of(1, 2));
    const stream = synthesizeBreezeSpeechStream({ ...options, networkTimeoutMs: 15 });
    await stream.next(); await new Promise(resolve => setTimeout(resolve, 40));
    controller.enqueue(Uint8Array.of(3, 4)); controller.close();
    expect((await stream.next()).value).toEqual(Buffer.from([3, 4]));
    expect((await stream.next()).done).toBe(true);
  });
});
