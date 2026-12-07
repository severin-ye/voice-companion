import { createServer } from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { beforeEach, expect, it, vi } from 'vitest';
const preparation = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('../server/voice/engine.js', async original => ({
  ...await original<typeof import('../server/voice/engine.js')>(), prepareVoiceEngine: preparation,
}));
import { attachVoiceServer } from '../server/voice.js';
beforeEach(() => { preparation.mockReset(); preparation.mockResolvedValue(undefined); });

async function fixture(authorize = () => true, engine = 'livekit') {
  const server = createServer();
  const store = { getState: () => undefined, setState: vi.fn() };
  const wss = attachVoiceServer({ server, env: { SUMOER_VOICE_ENGINE: engine }, authorize,
    getPersona: () => '', memory: {} as any, store: store as any, dreams: {} as any, explicitMemories: {} as any });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const clients: WebSocket[] = [];
  return { wss, connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/api/voice`);
    ws.on('error', () => {}); clients.push(ws); return ws;
  }, async close() {
    for (const ws of clients) if (ws.readyState !== WebSocket.CLOSED) {
      const ended = new Promise<void>(resolve => ws.once('close', () => resolve())); ws.terminate(); await ended;
    }
    if ((wss as any)._state !== 2) await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

it('holds the real WS upgrade until authenticated engine readiness', async () => {
  let ready!: () => void;
  preparation.mockReturnValue(new Promise(resolve => { ready = resolve; }));
  const f = await fixture();
  try {
    const ws = f.connect(); const opened = vi.fn(); ws.on('open', opened);
    await vi.waitFor(() => expect(preparation).toHaveBeenCalledOnce());
    expect(ws.readyState).toBe(WebSocket.CONNECTING); expect(opened).not.toHaveBeenCalled();
    const open = once(ws, 'open'); ready(); await open;
    expect(opened).toHaveBeenCalledOnce();
  } finally { await f.close(); }
});

it.each([false, 'throw'] as const)('rejects authorization %s before any SDK preparation', async decision => {
  const f = await fixture(() => { if (decision === 'throw') throw new Error('auth failed'); return false; });
  try {
    const ws = f.connect();
    const code = await new Promise<number>(resolve => ws.on('unexpected-response', (_req, response) => { response.resume(); resolve(response.statusCode!); }));
    expect(code).toBe(decision === 'throw' ? 503 : 401); expect(preparation).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it('returns 503 when preparation fails without opening or falling back', async () => {
  preparation.mockRejectedValue(new Error('native load failed'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {}); const f = await fixture();
  try {
    const ws = f.connect(); const open = vi.fn(); ws.on('open', open);
    const code = await new Promise<number>(resolve => ws.on('unexpected-response', (_req, response) => { response.resume(); resolve(response.statusCode!); }));
    expect(code).toBe(503); expect(open).not.toHaveBeenCalled(); expect(log).toHaveBeenCalled();
  } finally { await f.close(); log.mockRestore(); }
});

it('does not reopen a client that disconnects while preparation is pending', async () => {
  let ready!: () => void; preparation.mockReturnValue(new Promise(resolve => { ready = resolve; }));
  const f = await fixture();
  try {
    const ws = f.connect(); const open = vi.fn(); ws.on('open', open);
    await vi.waitFor(() => expect(preparation).toHaveBeenCalledOnce());
    const close = new Promise(resolve => ws.once('close', resolve)); ws.terminate(); await close;
    ready(); await new Promise(resolve => setTimeout(resolve, 10));
    expect(open).not.toHaveBeenCalled(); expect(f.wss.clients.size).toBe(0);
  } finally { ready(); await f.close(); }
});

it('rejects an upgrade if its WS server closes during preparation', async () => {
  let ready!: () => void; preparation.mockReturnValue(new Promise(resolve => { ready = resolve; }));
  const f = await fixture();
  try {
    const ws = f.connect();
    const response = new Promise<number>(resolve => ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode!); }));
    await vi.waitFor(() => expect(preparation).toHaveBeenCalledOnce());
    await new Promise<void>(resolve => f.wss.close(() => resolve())); ready();
    expect(await response).toBe(503);
  } finally { ready(); await f.close(); }
});

it('accepts legacy without triggering native readiness', async () => {
  const f = await fixture(() => true, 'legacy');
  try { await once(f.connect(), 'open'); expect(preparation).not.toHaveBeenCalled(); }
  finally { await f.close(); }
});
