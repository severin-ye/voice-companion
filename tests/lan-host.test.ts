import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { createHash } from 'node:crypto';
import { connect, type AddressInfo } from 'node:net';
import express from 'express';
import WebSocket, { WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import { createAccessPolicy, installAccess } from '../server/access.js';
import { LanHost, installLanHostControls } from '../server/lan-host.js';
import { installDeviceLinkRoutes } from '../server/device-links.js';

const desktopToken = 'desktop-access-token-0123456789abcdef';

it('durable phone authentication survives server restarts and revokes the previously selected device', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sumoer-device-host-'));
  const app = express(); app.use(express.json());
  let registry: string | undefined; let takeovers=0;
  const host = new LanHost({ app, dataDir: directory, addresses: () => ['127.0.0.1'], automaticTransport:true,
    deviceState: { load:()=>registry, save:value=>{registry=value;}, onTakeover:async()=>{takeovers++;} }, attachVoice:()=>{} });
  installDeviceLinkRoutes(app,host.devices!,{bootstrapAllowed:host.bootstrapAllowed,boundaryAllowed:host.boundaryAllowed,localAllowed:()=>false});
  installAccess(app,createAccessPolicy(desktopToken,8787,{}),desktopToken,host.accessFor);
  app.get('/api/shared',(_req,res)=>res.json({ok:true}));
  const firstId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; const secondId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const firstKey='p'.repeat(43), secondKey='q'.repeat(43);
  try {
    let state=await host.setEnabled(true);
    const parse = (status:typeof state)=>JSON.parse(Buffer.from(status.credentials.find(e=>e.kind==='automatic')!.credential.slice('sumoer-connect-v1:'.length),'base64url').toString());
    const original=parse(state);
    let url=`https://127.0.0.1:${state.port}`;
    const headers=(token:string)=>({Host:'10.144.144.1:8443','X-Sumoer-Access':token});
    const enroll=(id:string,key:string)=>tls(url+'/api/device/enroll',{headers:headers(original.token),method:'POST',body:{id,name:'小米 15',key}});
    expect((await enroll(firstId,firstKey)).body.selected).toBe(true);
    expect((await enroll(secondId,secondKey)).body.selected).toBe(false);
    expect((await tls(url+'/api/shared',{headers:headers(original.token)})).status).toBe(401);
    expect((await tls(url+'/api/shared',{headers:headers(secondKey)})).status).toBe(401);
    const cookie=await tls(url+'/api/access',{headers:headers(firstKey),method:'POST',body:{token:firstKey}});
    expect(cookie.cookie).toContain('sumoer_access_8443='+firstKey);
    expect((await tls(url+'/api/shared',{headers:{Host:'10.144.144.1:8443',Cookie:cookie.cookie.split(';')[0]}})).status).toBe(200);
    await host.devices!.select(secondId); expect(takeovers).toBe(1);
    expect((await tls(url+'/api/shared',{headers:headers(firstKey)})).status).toBe(401);
    expect((await tls(url+'/api/shared',{headers:headers(secondKey)})).status).toBe(200);
    await host.setEnabled(false); state=await host.setEnabled(true); url=`https://127.0.0.1:${state.port}`;
    expect(parse(state).token).toBe(original.token); expect(parse(state).certificateSha256).toBe(original.certificateSha256);
    expect(host.devices!.snapshot().selectedDeviceId).toBe(secondId);
    expect(host.status().phoneConnected).toBe(false);
    expect((await tls(url+'/api/shared',{headers:headers(secondKey)})).status).toBe(200);
  } finally {await host.close(); await rm(directory,{recursive:true,force:true});}
});

it('automatic application transport can publish one identity without a LAN address and preserves legacy credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sumoer-auto-host-'));
  const app = express();
  const host = new LanHost({ app, dataDir: directory, addresses: () => [], automaticTransport: true, attachVoice: () => {} });
  try {
    const state = await host.setEnabled(true);
    expect(state.enabled).toBe(true);
    const entry = state.credentials.find(item => item.kind === 'automatic');
    expect(entry).toBeDefined();
    const data = JSON.parse(Buffer.from(entry!.credential.slice('sumoer-connect-v1:'.length), 'base64url').toString());
    expect(data.origin).toBe('https://10.144.144.1:8443');
    expect(data.lanOrigins).toEqual([]);
    expect(data.token.length).toBeGreaterThanOrEqual(32);
    expect(data.certificateSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(data.remote).toBeUndefined();
    expect(data.bluetooth).toBeUndefined(); // Adapter metadata is supplied by the trusted desktop bridge.
  } finally { await host.close(); await rm(directory, { recursive: true, force: true }); }
});

it('only authenticated phone activity supplies a bounded transport observation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sumoer-route-presence-'));
  const app = express();
  const host = new LanHost({ app, dataDir: directory, addresses: () => ['127.0.0.1'], automaticTransport: true, attachVoice: () => {} });
  installAccess(app, createAccessPolicy(desktopToken, 8787, {}), desktopToken, host.accessFor);
  app.get('/api/shared', (_req, res) => res.json({ ok: true }));
  try {
    const state = await host.setEnabled(true);
    const entry = state.credentials.find(item => item.kind === 'automatic')!;
    const data = JSON.parse(Buffer.from(entry.credential.slice('sumoer-connect-v1:'.length), 'base64url').toString());
    const url = `https://127.0.0.1:${state.port}/api/shared`;
    await tls(url, { headers: { Host: new URL(data.origin).host, 'X-Sumoer-Route': 'bluetooth' } });
    expect(host.status().phoneConnected).toBe(false);
    await tls(url, { headers: { Host: new URL(data.origin).host, 'X-Sumoer-Access': data.token, 'X-Sumoer-Route': 'bluetooth' } });
    expect(host.status().phoneConnected).toBe(true);
    expect(host.status().phoneTransport).toBe('bluetooth');
    expect(host.status().lastPhoneActivityAt).toEqual(expect.any(Number));
    await tls(url, { headers: { Host: new URL(data.origin).host, 'X-Sumoer-Access': data.token, 'X-Sumoer-Route': 'arbitrary-private-text' } });
    expect(host.status().phoneTransport).toBe('bluetooth');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 19000);
    expect(host.status().phoneTransport).toBe('unknown');
  } finally { vi.restoreAllMocks(); await host.close(); await rm(directory, { recursive: true, force: true }); }
});

it('remote credentials share the TLS backend, restrict control, and revoke both routes on rotation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sumoer-remote-host-'));
  const app = express(); app.use(express.json());
  let starts = 0, stops = 0;
  const remote = {
    available: () => true,
    status: () => ({ available: true, running: starts > stops }),
    start: async (port: number) => { starts++; return { origin: `https://10.144.144.1:${port}`, networkName: 'sumoer-' + String(starts).repeat(32), networkSecret: 's'.repeat(43), peers: ['tcp://public.easytier.cn:11010'] }; },
    stop: async () => { stops++; },
  };
  const host = new LanHost({ app, dataDir: directory, addresses: () => ['127.0.0.1', '10.144.144.1'], remote, attachVoice: () => {} });
  installAccess(app, createAccessPolicy(desktopToken, 8787, {}), desktopToken, host.accessFor);
  installLanHostControls(app, host);
  app.get('/api/shared', (_req, res) => res.json({ identity: 'same-store' }));
  try {
    const state = await host.setEnabled(true);
    const pair = JSON.parse(Buffer.from(state.credentials[0].credential.slice('sumoer-easytier-v1:'.length), 'base64url').toString());
    expect(Object.keys(pair).sort()).toEqual(['certificateSha256','lanOrigins','networkName','networkSecret','origin','peers','token']);
    expect(pair.lanOrigins).toEqual([`https://127.0.0.1:${state.port}`]);
    const url = `https://127.0.0.1:${state.port}`;
    const headers = { Host: new URL(pair.origin).host, 'X-Sumoer-Access': pair.token };
    expect((await tls(url + '/api/shared', { headers })).body.identity).toBe('same-store');
    expect((await tls(url + '/api/lan-host', { headers })).status).toBe(403);
    const next = await host.rotate();
    expect(starts).toBe(2); expect(stops).toBe(1);
    expect(next.credentials[0].credential).not.toBe(state.credentials[0].credential);
    expect((await tls(`https://127.0.0.1:${next.port}/api/shared`, { headers: { Host: `10.144.144.1:${next.port}`, 'X-Sumoer-Access': pair.token } })).status).toBe(401);
  } finally { await host.close(); await rm(directory, { recursive: true, force: true }); }
  expect(stops).toBe(2);
});
function credential(value: string) { return JSON.parse(Buffer.from(value.slice('sumoer-lan-v1:'.length), 'base64url').toString()) as { origin: string; token: string; certificateSha256: string }; }
function tls(url: string, options: { headers?: Record<string, string>; method?: string; body?: unknown; ca?: string } = {}) {
  return new Promise<{ status: number; cookie: string; body: any; fingerprint: string }>((resolve, reject) => {
    const req = request(url, { method: options.method || 'GET', headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers }, ...(options.ca ? { ca: options.ca } : { rejectUnauthorized: false }), agent: false }, res => {
      const cert = (res.socket as import('node:tls').TLSSocket).getPeerCertificate();
      let body = ''; res.on('data', data => body += data); res.on('end', () => resolve({ status: res.statusCode!, cookie: res.headers['set-cookie']?.[0] || '', body: JSON.parse(body), fingerprint: createHash('sha256').update(cert.raw).digest('hex') }));
    });
    req.on('error', reject); req.end(options.body ? JSON.stringify(options.body) : undefined);
  });
}

it('serves the same app via dedicated TLS auth, Secure cookie and WSS; revokes connections and persists identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sumoer-lan-'));
  const app = express(); app.use(express.json());
  const http = createServer(app);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const port = (http.address() as AddressInfo).port;
  let sharedWrites = 0; let attachments = 0;
  const websockets: WebSocketServer[] = [];
  const host = new LanHost({ app, dataDir: directory, addresses: () => ['127.0.0.1'], attachVoice: (server, authorize) => {
    attachments++;
    const wss = new WebSocketServer({ server, path: '/api/voice', verifyClient: (info: { req: import("node:http").IncomingMessage }) => authorize(info.req) });
    websockets.push(wss);
    wss.on('connection', ws => ws.send('shared-backend'));
  } });
  installAccess(app, createAccessPolicy(desktopToken, port, {}), desktopToken, host.accessFor);
  installLanHostControls(app, host);
  app.all('/api/shared', (_req, res) => res.json({ writes: ++sharedWrites }));
  const local = `http://127.0.0.1:${port}`;
  let live: WebSocket | undefined;
  try {
    expect(host.status()).toEqual({ enabled: false, credentials: [], phoneConnected: false, callState: 'idle', sessions: [] });
    expect((await fetch(`${local}/api/lan-host`)).status).toBe(401);
    expect((await fetch(`${local}/API/lan-host`)).status).toBe(401);
    const enabled = await fetch(`${local}/api/lan-host`, { method: 'PUT', headers: { 'X-Sumoer-Access': desktopToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
    expect(enabled.status).toBe(200);
    const state = await enabled.json(); const pair = credential(state.credentials[0].credential);
    expect(pair.token.length).toBeGreaterThanOrEqual(32); expect(pair.certificateSha256).toMatch(/^[a-f0-9]{64}$/);
    const identity = JSON.parse(await readFile(join(directory, 'lan-host', 'identity.json'), 'utf8'));
    const paired = await tls(`${pair.origin}/api/access`, { method: 'POST', body: { token: pair.token }, ca: identity.cert });
    expect(paired.status).toBe(200); expect(paired.fingerprint).toBe(pair.certificateSha256);
    expect(paired.cookie).toContain('Secure'); expect(paired.cookie).toContain('HttpOnly');
    expect((await tls(`${pair.origin}/api/shared`, { headers: { Cookie: paired.cookie.split(';')[0] }, ca: identity.cert })).body.writes).toBe(1);
    expect((await fetch(`${local}/api/shared`, { headers: { 'X-Sumoer-Access': desktopToken } })).status).toBe(200);
    expect(sharedWrites).toBe(2);
    expect((await tls(`${pair.origin}/api/shared`, { headers: { 'X-Sumoer-Access': desktopToken } })).status).toBe(401);
    expect((await fetch(`${local}/api/shared`, { headers: { 'X-Sumoer-Access': pair.token } })).status).toBe(401);
    expect((await tls(`${pair.origin}/api/access`, { method: 'POST', body: { token: desktopToken } })).status).toBe(401);
    expect((await tls(`${pair.origin}/api/shared`, { headers: { 'X-Sumoer-Access': pair.token, Origin: 'https://evil.test' } })).status).toBe(403);
    expect((await tls(`${pair.origin}/api/shared`, { headers: { 'X-Sumoer-Access': pair.token, Host: 'evil.test' } })).status).toBe(403);
    expect((await tls(`${pair.origin}/api/lan-host`, { headers: { 'X-Sumoer-Access': pair.token } })).status).toBe(403);
    live = new WebSocket(pair.origin.replace('https:', 'wss:') + '/api/voice', { ca: identity.cert, headers: { Cookie: paired.cookie.split(';')[0], Origin: pair.origin } });
    await new Promise<void>((resolve, reject) => { live!.once('message', message => { expect(message.toString()).toBe('shared-backend'); resolve(); }); live!.once('error', reject); });
    const revoked = new Promise<void>(resolve => live!.once('close', () => resolve()));
    const rotated = await host.rotate(); await revoked;
    const next = credential(rotated.credentials[0].credential);
    expect(next.token).not.toBe(pair.token); expect(next.certificateSha256).toBe(pair.certificateSha256);
    expect((await tls(`${next.origin}/api/shared`, { headers: { 'X-Sumoer-Access': pair.token } })).status).toBe(401);
    await host.setEnabled(false); expect(host.status().enabled).toBe(false);
    await expect(tls(`${next.origin}/api/shared`)).rejects.toThrow();
    const reopened = credential((await host.setEnabled(true)).credentials[0].credential);
    expect(reopened.token).not.toBe(next.token); expect(reopened.certificateSha256).toBe(pair.certificateSha256);
    expect(attachments).toBe(3);
  } finally {
    live?.terminate(); await host.close();
    for (const ws of websockets) { for (const client of ws.clients) client.terminate(); await new Promise<void>(resolve => ws.close(() => resolve())); }
    await new Promise<void>(resolve => http.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, 20000);

it('reports a safe no-network error while staying disabled', async () => {
  const host = new LanHost({ app: express(), dataDir: 'unused', addresses: () => [], attachVoice: () => { throw new Error('must not attach'); } });
  expect(await host.setEnabled(true)).toMatchObject({ enabled: false, credentials: [], error: expect.stringContaining('IPv4') });
  await host.close();
});

it('does not revoke a live or reconnecting phone call during mode changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sumoer-lan-call-'));
  let activeCalls = 0;
  const host = new LanHost({ app: express(), dataDir: directory,
    addresses: () => ['127.0.0.1'], activeCalls: () => activeCalls,
    attachVoice: () => {},
  });
  try {
    const first = await host.setEnabled(true);
    activeCalls = 1;
    expect(await host.setEnabled(false)).toMatchObject({ enabled: true, error: expect.stringContaining('挂断') });
    expect(await host.rotate()).toMatchObject({ enabled: true, error: expect.stringContaining('挂断') });
    expect(host.status().credentials).toEqual(first.credentials);
    activeCalls = 0;
    expect((await host.setEnabled(false)).enabled).toBe(false);
  } finally {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});
it('tracks authorized phone HTTPS leases and live WSS separately from TCP probes and desktop access', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sumoer-presence-'));
  const app = express(); app.use(express.json());
  let now = Date.now(); let sessions: { id: string; connected: boolean }[] = [];
  let wss: WebSocketServer | undefined; let live: WebSocket | undefined;
  const host = new LanHost({ app, dataDir: directory, addresses: () => ['192.168.1.25', '127.0.0.1'],
    sessions: () => sessions, voiceClients: () => wss?.clients.size ?? 0,
    attachVoice: (server, authorize) => { wss = new WebSocketServer({ server, path: '/api/voice', verifyClient: (info: { req: import('node:http').IncomingMessage }) => authorize(info.req) }); },
  });
  installAccess(app, createAccessPolicy(desktopToken, 8787, {}), desktopToken, host.accessFor);
  app.get('/api/dreams', (_req, res) => res.json([]));
  let clock: ReturnType<typeof vi.spyOn> | undefined;
  try {
    const state = await host.setEnabled(true); const pair = credential(state.credentials[0].credential);
    const url = `https://127.0.0.1:${state.port}`;
    const headers = { Host: new URL(pair.origin).host, 'X-Sumoer-Access': pair.token };
    clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const probe = connect(state.port!, '127.0.0.1'); await new Promise<void>(resolve => probe.once('connect', resolve));
    expect(host.status().connections).toBeGreaterThan(0); expect(host.status().phoneConnected).toBe(false); probe.destroy();
    await tls(url + '/api/dreams', { headers: { ...headers, 'X-Sumoer-Access': 'wrong' } });
    await tls(url + '/api/dreams', { headers: { 'X-Sumoer-Access': pair.token } });
    expect(host.status().phoneConnected).toBe(false);
    expect((await tls(url + '/api/dreams', { headers })).status).toBe(200);
    expect(host.status()).toMatchObject({ phoneConnected: true, callState: 'idle', sessions: [] });
    now += 5_000; await tls(url + '/api/dreams', { headers });
    now += 17_000; expect(host.status().phoneConnected).toBe(true);
    now += 2_000; expect(host.status().phoneConnected).toBe(false);
    live = new WebSocket(url.replace('https:', 'wss:') + '/api/voice', { rejectUnauthorized: false, headers });
    await new Promise<void>((resolve, reject) => { live!.once('open', resolve); live!.once('error', reject); });
    now += 60_000; expect(host.status()).toMatchObject({ phoneConnected: true, callState: 'connecting' });
    sessions = [{ id: 'call', connected: true }]; expect(host.status().callState).toBe('active');
    const closed = new Promise<void>(resolve => [...wss!.clients][0].once('close', () => resolve())); live.terminate(); await closed;
    sessions = [{ id: 'call', connected: false }];
    expect(host.status()).toMatchObject({ phoneConnected: false, callState: 'reconnecting', sessions });
    sessions = []; await tls(url + '/api/dreams', { headers });
    expect((await host.rotate()).phoneConnected).toBe(false);
    expect((await host.setEnabled(false))).toMatchObject({ phoneConnected: false, callState: 'idle', sessions: [] });
  } finally {
    clock?.mockRestore(); live?.terminate(); await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
