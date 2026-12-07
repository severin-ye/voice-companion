import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, WebSocket } from 'ws';
import { synthesizeCosyVoiceSpeechStream } from '../server/cosyvoice-speech.js';

const key = 'private-test-key';
const servers: WebSocketServer[] = [];
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(handle: (ws: WebSocket, message: any) => void) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 }); servers.push(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  let auth: string | undefined;
  server.on('connection', (ws, req) => {
    auth = req.headers.authorization;
    ws.on('message', data => handle(ws, JSON.parse(data.toString())));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  return { url: `ws://127.0.0.1:${address.port}`, auth: () => auth, server };
}
function event(ws: WebSocket, msg: any, name: string, extra = {}) {
  ws.send(JSON.stringify({ header: { task_id: msg.header.task_id, event: name, ...extra }, payload: {} }));
}
const collect = async (options: any) => {
  const chunks: Buffer[] = [];
  for await (const chunk of synthesizeCosyVoiceSpeechStream({ apiKey: key, text: '你好', ...options })) chunks.push(chunk);
  return Buffer.concat(chunks);
};
afterEach(async () => {
  for (const server of servers.splice(0)) {
    for (const client of server.clients) client.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
describe('CosyVoice native streaming PCM', () => {
  it('uses the authenticated protocol, defaults, early streaming and aligned PCM', async () => {
    const messages: any[] = []; let finish!: () => void;
    const f = await fixture((ws, msg) => {
      messages.push(msg);
      if (msg.header.action === 'run-task') event(ws, msg, 'task-started');
      if (msg.header.action === 'finish-task') {
        ws.send(Buffer.from([1, 2, 3]));
        finish = () => { ws.send(Buffer.from([4, 5, 6])); event(ws, msg, 'task-finished'); };
      }
    });
    const stream = synthesizeCosyVoiceSpeechStream({ apiKey: key, text: '你好', url: f.url });
    expect((await stream.next()).value).toEqual(Buffer.from([1, 2]));
    expect(f.auth()).toBe(`Bearer ${key}`);
    expect(messages.map(m => m.header.action)).toEqual(['run-task', 'continue-task', 'finish-task']);
    const run = messages[0];
    expect(run.header.task_id).toMatch(/^[\da-f-]{36}$/);
    expect(messages.every(m => m.header.task_id === run.header.task_id && m.header.streaming === 'duplex')).toBe(true);
    expect(run.payload).toEqual({ task_group: 'audio', task: 'tts', function: 'SpeechSynthesizer', model: 'cosyvoice-v3-flash', parameters: { text_type: 'PlainText', voice: 'longfeifei_v3', format: 'pcm', sample_rate: 24000, volume: 50, rate: 1, pitch: 1 }, input: {} });
    expect(messages[1].payload).toEqual({ input: { text: '你好' } });
    expect(messages[2].payload).toEqual({ input: {} });
    finish(); expect((await stream.next()).value).toEqual(Buffer.from([3, 4, 5, 6]));
    expect((await stream.next()).done).toBe(true);
  });
  it('accepts documented sentence metadata between audio frames', async () => {
    const f = await fixture((ws, msg) => {
      if (msg.header.action === 'run-task') event(ws, msg, 'task-started');
      if (msg.header.action === 'finish-task') {
        for (const type of ['sentence-begin','sentence-synthesis','sentence-end']) {
          ws.send(JSON.stringify({header:{task_id:msg.header.task_id,event:'result-generated'},payload:{output:{type}}}));
          if (type==='sentence-synthesis')ws.send(Buffer.from([1,2]));
        }
        event(ws,msg,'task-finished');
      }
    });
    expect(await collect({url:f.url})).toEqual(Buffer.from([1,2]));
  });
  it.each(['empty', 'odd', 'close', 'wrong-id', 'malformed', 'early-binary', 'early-finished', 'duplicate-start', 'failed'])('rejects %s responses safely', async scenario => {
    const f = await fixture((ws, msg) => {
      if (msg.header.action === 'run-task') {
        if (scenario === 'wrong-id') { event(ws, { header: { task_id: 'other' } }, 'task-started'); return; }
        if (scenario === 'malformed') { ws.send('{'); return; }
        if (scenario === 'early-binary') { ws.send(Buffer.from([1, 2])); return; }
        if (scenario === 'early-finished') { event(ws, msg, 'task-finished'); return; }
        event(ws, msg, 'task-started');
      }
      if (msg.header.action === 'finish-task') {
        if (scenario === 'close') { ws.close(); return; }
        if (scenario === 'duplicate-start') { event(ws, msg, 'task-started'); return; }
        if (scenario === 'failed') { event(ws, msg, 'task-failed', { error_code: 'Bad', error_message: key + 'X'.repeat(20_000) }); return; }
        if (scenario === 'odd') ws.send(Buffer.from([1]));
        event(ws, msg, 'task-finished');
      }
    });
    const err = await collect({ url: f.url }).then(() => { throw new Error('Expected failure'); }, e => e as Error);
    expect(err.message).toMatch(/CosyVoice/); expect(err.message).not.toContain(key); expect(err.message.length).toBeLessThan(4200);
  });
  it('times out a silent peer and task-started wait', async () => {
    const f = await fixture(() => {});
    await expect(collect({ url: f.url, networkTimeoutMs: 30 })).rejects.toThrow(/timed out/);
  });
  it('aborts before connection and while waiting', async () => {
    const f = await fixture(() => {}); const abort = new AbortController();
    const pending = collect({ url: f.url, signal: abort.signal });
    await delay(10); abort.abort(); await expect(pending).rejects.toThrow(/aborted/);
    await expect(collect({ url: f.url, signal: abort.signal })).rejects.toThrow(/aborted/);
  });
  it('stops on abort during downstream pause, and closes on consumer return', async () => {
    let closed = 0;
    const f = await fixture((ws, msg) => {
      if (msg.header.action === 'run-task') { ws.once('close', () => closed++); event(ws, msg, 'task-started'); }
      if (msg.header.action === 'finish-task') { ws.send(Buffer.from([1, 2])); ws.send(Buffer.from([3, 4])); }
    });
    const abort = new AbortController();
    const stream = synthesizeCosyVoiceSpeechStream({ apiKey: key, text: '你好', url: f.url, signal: abort.signal });
    await stream.next(); abort.abort(); await expect(stream.next()).rejects.toThrow(/aborted/);
    const second = synthesizeCosyVoiceSpeechStream({ apiKey: key, text: '你好', url: f.url });
    await second.next(); await second.return(undefined); await delay(20); expect(closed).toBe(2);
  });
  it('excludes downstream pauses from inactivity and drains backpressure through terminal frames', async () => {
    const f = await fixture((ws, msg) => {
      if (msg.header.action === 'run-task') event(ws, msg, 'task-started');
      if (msg.header.action === 'finish-task') {
        ws.send(Buffer.from([1, 2]));
        setTimeout(() => { for (let n = 0; n < 32; n++) ws.send(Buffer.alloc(32_768, n)); event(ws, msg, 'task-finished'); }, 5);
      }
    });
    const stream = synthesizeCosyVoiceSpeechStream({ apiKey: key, text: '你好', url: f.url, networkTimeoutMs: 40 });
    expect((await stream.next()).value).toEqual(Buffer.from([1, 2]));
    await delay(100);
    let bytes = 0; for await (const chunk of stream) bytes += chunk.length;
    expect(bytes).toBe(32 * 32_768);
  });
  it.each([{ apiKey: '' }, { text: ' ' }, { voice: '' }, { model: '' }, { networkTimeoutMs: 0 }])('rejects invalid input %j', async overrides => {
    await expect(collect(overrides)).rejects.toThrow(/CosyVoice/);
  });
});
