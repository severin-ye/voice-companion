import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import { DeviceLinks, installDeviceLinkRoutes } from '../server/device-links.js';

const phone = (name = '小米15') => ({ id: randomUUID(), name, key: randomBytes(32).toString('base64url') });
const other = () => ({ ...phone('测试安卓'), key: 'b'.repeat(43) });
function fixture(onTakeover: () => Promise<void> | void = () => {}) {
  let saved: string | undefined;
  const options = { load: () => saved, save: (value: string) => { saved = value; }, onTakeover, endpoints: () => ({ lanOrigins: ['https://127.0.0.1:9000'] }) };
  return { links: new DeviceLinks(options), restart: () => new DeviceLinks(options), saved: () => saved };
}
afterEach(() => vi.useRealTimers());

it('persists only hashes, restores named offline selection, and never auto-selects a later phone', () => {
  const f = fixture(); const a = phone(); const b = other();
  expect(f.links.enroll(a)).toMatchObject({ deviceId: a.id, selected: true, generation: 1 });
  f.links.enroll(a); f.links.enroll(b);
  expect(f.saved()).not.toContain(a.key);
  expect(f.saved()).not.toContain(b.key);
  const restored = f.restart();
  expect(restored.snapshot()).toMatchObject({ selectedDeviceId: a.id, generation: 1, devices: [
    { id: a.id, name: a.name, selected: true, reachable: false }, { id: b.id, selected: false, reachable: false },
  ] });
  expect(JSON.stringify(restored.snapshot())).not.toContain('keyHash');
  expect(restored.selectedMatches(a.key)).toBe(true);
  expect(restored.selectedMatches(b.key)).toBe(false);
  expect(restored.isDeviceToken(b.key)).toBe(true);
  expect(() => restored.enroll({ ...a, key: b.key })).toThrow('device_unauthorized');
  restored.enroll({ ...a, name: '我的手机' });
  expect(restored.snapshot().devices[0].name).toBe('我的手机');
});

it('fails closed on corrupt or unknown persisted data without overwriting it', () => {
  for (const data of ['no-json', '{}', '{"version":2}', JSON.stringify({ version: 1, devices: [], selectedId: randomUUID(), generation: 0 })]) {
    const save = vi.fn();
    expect(() => new DeviceLinks({ load: () => data, save, onTakeover() {}, endpoints: () => ({}) })).toThrow('device_state_invalid');
    expect(save).not.toHaveBeenCalled();
  }
});

it('rejects invalid identifiers, names, keys and excess devices without mutation', () => {
  const f = fixture();
  for (const invalid of [{ ...phone(), id: '../abc' }, { ...phone(), name: 'x'.repeat(81) }, { ...phone(), name: '\n' }, { ...phone(), name: '<script>' }, { ...phone(), key: 'short' }]) {
    expect(() => f.links.enroll(invalid)).toThrow('device_invalid');
  }
  expect(f.saved()).toBeUndefined();
  for (let i = 0; i < 16; i++) f.links.enroll(phone());
  expect(() => f.links.enroll(phone())).toThrow('device_limit');
  expect(f.links.snapshot().devices).toHaveLength(16);
});

it('revokes authorization during takeover, commits after cleanup, and wakes pending devices', async () => {
  let finish!: () => void;
  const f = fixture(() => new Promise<void>((resolve) => { finish = resolve; }));
  const a = phone(); const b = other(); f.links.enroll(a); f.links.enroll(b);
  const poll = f.links.waitForLink(b.id, b.key, 1, 'lan');
  const selected = f.links.select(b.id);
  await Promise.resolve();
  expect(f.links.selectedMatches(a.key)).toBe(false);
  expect(f.links.snapshot().selectedDeviceId).toBe(a.id);
  finish(); await selected;
  await expect(poll).resolves.toMatchObject({ selected: true, generation: 2 });
  expect(f.links.selectedMatches(b.key)).toBe(true);
  f.links.enroll(a);
  expect(f.links.snapshot().selectedDeviceId).toBe(b.id);
  f.links.close();
});

it('keeps old selection on cleanup or persistence failure and serializes selections', async () => {
  const f = fixture(() => { throw new Error('private cleanup details'); });
  const a = phone(); const b = other(); f.links.enroll(a); f.links.enroll(b);
  await expect(f.links.select(b.id)).rejects.toThrow('device_takeover_failed');
  expect(f.links.snapshot().selectedDeviceId).toBe(a.id);
  expect(f.links.selectedMatches(a.key)).toBe(true);
  expect(f.restart().snapshot().selectedDeviceId).toBe(a.id);
  const calls: string[] = [];
  const g = fixture(async () => { calls.push('start'); await Promise.resolve(); calls.push('end'); });
  g.links.enroll(a); g.links.enroll(b);
  await Promise.all([g.links.select(b.id), g.links.select(a.id)]);
  expect(calls).toEqual(['start', 'end', 'start', 'end']);
  expect(g.links.snapshot().selectedDeviceId).toBe(a.id);
});

it('does not publish enrollment or selection if durable save fails', async () => {
  let failing = true;
  const links = new DeviceLinks({ load: () => undefined, save() { if (failing) throw new Error('private disk location'); }, onTakeover() {}, endpoints: () => ({}) });
  const a = phone(); const b = other();
  expect(() => links.enroll(a)).toThrow('device_state_unavailable');
  expect(links.hasDevices()).toBe(false);
  failing = false; links.enroll(a); links.enroll(b); failing = true;
  await expect(links.select(b.id)).rejects.toThrow('device_state_unavailable');
  expect(links.snapshot()).toMatchObject({ selectedDeviceId: a.id, generation: 1 });
  expect(links.selectedMatches(a.key)).toBe(true);
});

it('wakes an already selected device idempotently without interrupting calls or advancing generation', async () => {
  const takeover = vi.fn(); const f = fixture(takeover); const a = phone(); f.links.enroll(a);
  const waiting = f.links.waitForLink(a.id, a.key, 1, 'bluetooth');
  await f.links.select(a.id);
  await expect(waiting).resolves.toMatchObject({ selected: true, generation: 1 });
  expect(takeover).not.toHaveBeenCalled();
  f.links.close();
});

it('reopens with offline identities and rejects a takeover from the previous listener lifetime', async () => {
  let finish!: () => void;
  const f = fixture(() => new Promise<void>((resolve) => { finish = resolve; }));
  const a = phone(); const b = other(); f.links.enroll(a); f.links.enroll(b);
  const selection = f.links.select(b.id); await Promise.resolve();
  f.links.close(); f.links.reopen(); finish();
  await expect(selection).rejects.toThrow('device_links_closed');
  expect(f.links.snapshot()).toMatchObject({ selectedDeviceId: a.id, devices: [{ reachable: false }, { reachable: false }] });
  expect(f.links.selectedMatches(a.key)).toBe(true);
  await expect(f.links.waitForLink(a.id, a.key, -1)).resolves.toMatchObject({ selected: true });
});

it('aborts HTTP long polls when the response transport closes', async () => {
  const f = fixture(); const a = phone(); f.links.enroll(a);
  const app = express(); let ended!: () => void;
  const finished = new Promise<void>((resolve) => { ended = resolve; });
  app.use((_req, res, next) => { res.once('close', ended); next(); });
  installDeviceLinkRoutes(app, f.links, { bootstrapAllowed: () => true, boundaryAllowed: () => true, localAllowed: () => true });
  const server = createServer(app); await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const abort = new AbortController();
  try {
    const pending = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/device/link?generation=1`, { signal: abort.signal, headers: { 'X-Sumoer-Access': a.key, 'X-Sumoer-Device': a.id } }).catch((failure) => failure);
    // Wait until the authenticated HTTP request has reached the link implementation.
    await vi.waitFor(() => expect(f.links.snapshot().devices[0].reachable).toBe(true));
    abort.abort(); await pending; await finished;
    // A subsequent request can acquire the single pending slot and finish normally.
    const fresh = f.links.waitForLink(a.id, a.key, 1);
    await f.links.select(a.id); await expect(fresh).resolves.toMatchObject({ selected: true });
  } finally { f.links.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); }
});

it('tracks only authenticated presence and exact routes, expires it and cleans abort/replacement/close timers', async () => {
  vi.useFakeTimers();
  const f = fixture(); const a = phone(); f.links.enroll(a);
  await expect(f.links.waitForLink(a.id, 'z'.repeat(43), 0, 'lan')).rejects.toThrow('device_unauthorized');
  expect(f.links.snapshot().devices[0].reachable).toBe(false);
  await f.links.waitForLink(a.id, a.key, 0, 'lan');
  expect(f.links.snapshot().devices[0]).toMatchObject({ reachable: true, route: 'lan' });
  const abort = new AbortController();
  const pending = f.links.waitForLink(a.id, a.key, 1, 'fake-route', abort.signal);
  expect(vi.getTimerCount()).toBe(1);
  abort.abort(); await expect(pending).rejects.toThrow('device_poll_aborted');
  expect(vi.getTimerCount()).toBe(0);
  const previous = f.links.waitForLink(a.id, a.key, 1);
  const replacement = f.links.waitForLink(a.id, a.key, 1);
  await expect(previous).resolves.toMatchObject({ generation: 1 });
  expect(vi.getTimerCount()).toBe(1);
  f.links.close(); await expect(replacement).rejects.toThrow('device_links_closed');
  expect(vi.getTimerCount()).toBe(0);
  expect(f.links.snapshot().devices[0].reachable).toBe(false);
  expect(f.restart().hasDevices()).toBe(true);
});

it('expires presence after 35 seconds and bounds each long poll to 25 seconds', async () => {
  vi.useFakeTimers(); const f = fixture(); const a = phone(); f.links.enroll(a);
  const pending = f.links.waitForLink(a.id, a.key, 1, 'public');
  await vi.advanceTimersByTimeAsync(25_000);
  await expect(pending).resolves.toMatchObject({ selected: true, generation: 1 });
  await vi.advanceTimersByTimeAsync(10_001);
  expect(f.links.snapshot().devices[0].reachable).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('mounts bootstrap enrollment and header-only control before access while limiting selection to desktop', async () => {
  const f = fixture(); const app = express(); app.use(express.json());
  installDeviceLinkRoutes(app, f.links, {
    bootstrapAllowed: (req) => req.headers['x-bootstrap'] === 'yes',
    boundaryAllowed: (req) => req.headers['x-boundary'] === 'yes',
    localAllowed: (req) => req.headers['x-local'] === 'yes',
  });
  const server = createServer(app); await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; const a = phone(); const b = other();
  const post = (path: string, body: unknown, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    expect((await post('/api/device/enroll', a)).status).toBe(401);
    expect((await post('/api/device/enroll', a, { 'x-bootstrap': 'yes' })).status).toBe(200);
    await post('/api/device/enroll', b, { 'x-bootstrap': 'yes' });
    expect((await fetch(base + `/api/device/link?generation=0&token=${a.key}&device=${a.id}`, { headers: { 'x-boundary': 'yes' } })).status).toBe(401);
    expect((await fetch(base + '/api/device/link?generation=0', { headers: { 'x-sumoer-access': a.key, 'x-sumoer-device': a.id } })).status).toBe(403);
    const response = await fetch(base + '/api/device/link?generation=0', { headers: { 'x-boundary': 'yes', 'x-sumoer-access': a.key, 'x-sumoer-device': a.id } });
    expect(await response.json()).toMatchObject({ selected: true, endpoints: { lanOrigins: ['https://127.0.0.1:9000'] } });
    expect((await post('/api/lan-host/devices/select', { id: b.id }, { 'x-sumoer-access': b.key })).status).toBe(403);
    expect((await post('/api/lan-host/devices/select', { id: b.id }, { 'x-local': 'yes' })).status).toBe(200);
    expect(f.links.snapshot().selectedDeviceId).toBe(b.id);
  } finally { f.links.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); }
});
