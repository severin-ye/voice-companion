import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Express, Response } from 'express';

type Device = { id: string; name: string; keyHash: string; pairedAt: string };
type Registry = { version: 1; devices: Device[]; selectedId?: string; generation: number };
type Route = 'bluetooth' | 'lan' | 'public';
type LinkReply = { selected: boolean; generation: number; endpoints: Record<string, unknown> };
type Pending = { finish: (error?: Error) => void };
export type DeviceLinksOptions = {
  load: () => string | undefined;
  save: (json: string) => void;
  onTakeover: () => Promise<void> | void;
  endpoints: () => Record<string, unknown>;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const validName = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 80 && value === value.trim() && !/[<>\p{Cc}\p{Cf}]/u.test(value);
const hash = (key: string) => createHash('sha256').update(key).digest('hex');
const sameHash = (a: string, b: string) => timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const error = (code: string) => new Error(code);

/** Persistent identities are separate from process-local authenticated presence and active lease. */
export class DeviceLinks {
  private registry: Registry;
  private readonly presence = new Map<string, { lastSeenAt: number; route?: Route }>();
  private readonly pending = new Map<string, Pending>();
  private selections: Promise<void> = Promise.resolve();
  private transitioning = false;
  private closed = false;
  private lifetime = 0;

  constructor(private readonly options: DeviceLinksOptions) {
    let saved: string | undefined;
    try { saved = options.load(); } catch { throw error('device_state_unavailable'); }
    if (saved === undefined) { this.registry = { version: 1, devices: [], generation: 0 }; return; }
    try {
      const data = JSON.parse(saved) as Registry;
      if (!data || data.version !== 1 || !Array.isArray(data.devices) || data.devices.length > 16
        || !Number.isSafeInteger(data.generation) || data.generation < 0
        || Object.keys(data).some((key) => !['version', 'devices', 'selectedId', 'generation'].includes(key))) throw error('invalid');
      const ids = new Set<string>(); const hashes = new Set<string>();
      for (const device of data.devices) {
        if (!device || !validId(device.id) || !validName(device.name) || typeof device.keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(device.keyHash)
          || typeof device.pairedAt !== 'string' || !Number.isFinite(Date.parse(device.pairedAt))
          || Object.keys(device).some((key) => !['id', 'name', 'keyHash', 'pairedAt'].includes(key))
          || ids.has(device.id) || hashes.has(device.keyHash)) throw error('invalid');
        ids.add(device.id); hashes.add(device.keyHash);
      }
      if (data.selectedId !== undefined && (!validId(data.selectedId) || !ids.has(data.selectedId))) throw error('invalid');
      this.registry = data;
    } catch { throw error('device_state_invalid'); }
  }

  private commit(next: Registry): void {
    try { this.options.save(JSON.stringify(next)); } catch { throw error('device_state_unavailable'); }
    this.registry = next;
  }

  hasDevices(): boolean { return this.registry.devices.length > 0; }

  accessToken(request: IncomingMessage): string | undefined {
    const header = request.headers['x-sumoer-access'];
    if (typeof header === 'string' && KEY.test(header)) return header;
    for (const part of request.headers.cookie?.split(';') || []) {
      const match = /^sumoer_access_\d+=([A-Za-z0-9_-]{43})$/.exec(part.trim());
      if (match) return match[1];
    }
    return undefined;
  }

  isDeviceToken(token: string): boolean {
    if (typeof token !== 'string' || !KEY.test(token)) return false;
    const expected = hash(token);
    return this.registry.devices.some((device) => sameHash(device.keyHash, expected));
  }

  selectedMatches(token: string): boolean {
    if (this.closed || this.transitioning || typeof token !== 'string' || !KEY.test(token)) return false;
    const selected = this.registry.devices.find((device) => device.id === this.registry.selectedId);
    return Boolean(selected && sameHash(selected.keyHash, hash(token)));
  }

  enroll(body: unknown): { deviceId: string; selected: boolean; generation: number } {
    if (this.closed) throw error('device_links_closed');
    const value = body as { id?: unknown; name?: unknown; key?: unknown } | null;
    if (!value || !validId(value.id) || !validName(value.name) || typeof value.key !== 'string' || !KEY.test(value.key)) throw error('device_invalid');
    const { id, name, key } = value; const keyHash = hash(key);
    const existing = this.registry.devices.find((device) => device.id === id);
    if (existing && !sameHash(existing.keyHash, keyHash)) throw error('device_unauthorized');
    if (!existing && this.registry.devices.some((device) => sameHash(device.keyHash, keyHash))) throw error('device_key_conflict');
    if (!existing && this.registry.devices.length >= 16) throw error('device_limit');
    if (!existing || existing.name !== name) {
      const devices = existing
        ? this.registry.devices.map((device) => device.id === id ? { ...device, name } : device)
        : [...this.registry.devices, { id, name, keyHash, pairedAt: new Date().toISOString() }];
      // Only the first ever enrollment can implicitly acquire the active lease.
      const first = !this.hasDevices() && this.registry.selectedId === undefined;
      this.commit({ ...this.registry, devices, ...(first ? { selectedId: id, generation: this.registry.generation + 1 } : {}) });
    }
    return { deviceId: id, selected: this.registry.selectedId === id, generation: this.registry.generation };
  }

  snapshot() {
    const now = Date.now();
    return { devices: this.registry.devices.map((device) => {
      const seen = this.presence.get(device.id);
      const reachable = !this.closed && (this.pending.has(device.id) || Boolean(seen && now - seen.lastSeenAt < 35_000));
      return { id: device.id, name: device.name, selected: device.id === this.registry.selectedId, reachable,
        ...(seen ? { lastSeenAt: new Date(seen.lastSeenAt).toISOString(), ...(seen.route ? { route: seen.route } : {}) } : {}) };
    }), ...(this.registry.selectedId ? { selectedDeviceId: this.registry.selectedId } : {}), generation: this.registry.generation };
  }

  select(id: unknown): Promise<void> {
    const lifetime = this.lifetime;
    const action = this.selections.then(async () => {
      if (this.closed || lifetime !== this.lifetime) throw error('device_links_closed');
      if (!validId(id) || !this.registry.devices.some((device) => device.id === id)) throw error('device_not_found');
      if (this.registry.selectedId !== id) {
        this.transitioning = true;
        try {
          try { await this.options.onTakeover(); } catch { throw error('device_takeover_failed'); }
          if (this.closed || lifetime !== this.lifetime) throw error('device_links_closed');
          this.commit({ ...this.registry, selectedId: id, generation: this.registry.generation + 1 });
        } finally { this.transitioning = false; }
        for (const poll of [...this.pending.values()]) poll.finish();
      } else { this.pending.get(id)?.finish(); }
    });
    this.selections = action.catch(() => {});
    return action;
  }

  private reply(id: string): LinkReply {
    return { selected: this.registry.selectedId === id, generation: this.registry.generation, endpoints: this.options.endpoints() };
  }

  async waitForLink(id: unknown, key: unknown, generation?: number, route?: unknown, signal?: AbortSignal): Promise<LinkReply> {
    if (this.closed) throw error('device_links_closed');
    if (!validId(id) || typeof key !== 'string' || !KEY.test(key)) throw error('device_unauthorized');
    const device = this.registry.devices.find((entry) => entry.id === id);
    if (!device || !sameHash(device.keyHash, hash(key))) throw error('device_unauthorized');
    if (signal?.aborted) throw error('device_poll_aborted');
    const previous = this.presence.get(id);
    const validRoute = route === 'bluetooth' || route === 'lan' || route === 'public' ? route : previous?.route;
    this.presence.set(id, { lastSeenAt: Date.now(), ...(validRoute ? { route: validRoute } : {}) });
    this.pending.get(id)?.finish();
    if (generation === undefined || generation !== this.registry.generation) return this.reply(id);
    return new Promise<LinkReply>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const abort = () => pending.finish(error('device_poll_aborted'));
      const pending: Pending = { finish: (failure) => {
        if (this.pending.get(id) !== pending) return;
        this.pending.delete(id); clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (failure) reject(failure);
        else { try { resolve(this.reply(id)); } catch { reject(error('device_endpoints_unavailable')); } }
      } };
      this.pending.set(id, pending);
      timer = setTimeout(() => pending.finish(), 25_000); timer.unref?.();
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  close(): void {
    this.closed = true; this.lifetime++;
    for (const poll of [...this.pending.values()]) poll.finish(error('device_links_closed'));
    this.presence.clear();
  }

  reopen(): void { this.closed = false; }
}

function respondError(response: Response, failure: unknown): void {
  const code = failure instanceof Error && /^device_[a-z_]+$/.test(failure.message) ? failure.message : 'device_unavailable';
  const status = code === 'device_unauthorized' ? 401 : code === 'device_not_found' ? 404
    : ['device_limit', 'device_key_conflict'].includes(code) ? 409 : code === 'device_invalid' ? 400 : 503;
  if (!response.destroyed && !response.writableEnded) response.status(status).json({ error: code });
}

export function installDeviceLinkRoutes(app: Express, links: DeviceLinks, checks: {
  bootstrapAllowed: (request: IncomingMessage) => boolean;
  boundaryAllowed: (request: IncomingMessage) => boolean;
  localAllowed: (request: IncomingMessage) => boolean;
}): void {
  app.post('/api/device/enroll', (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (!checks.bootstrapAllowed(request)) { response.status(401).json({ error: 'device_unauthorized' }); return; }
    try { response.json(links.enroll(request.body)); } catch (failure) { respondError(response, failure); }
  });
  app.get('/api/device/link', async (request, response) => {
    response.setHeader('Cache-Control', 'no-store'); response.setHeader('Referrer-Policy', 'no-referrer');
    if (!checks.boundaryAllowed(request)) { response.status(403).json({ error: 'device_boundary_denied' }); return; }
    const value = request.query.generation;
    if (value !== undefined && (typeof value !== 'string' || !/^(?:-1|\d{1,16})$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      response.status(400).json({ error: 'device_invalid' }); return;
    }
    const abort = new AbortController();
    const cancel = () => abort.abort();
    request.once('aborted', cancel); response.once('close', cancel);
    try {
      const result = await links.waitForLink(request.headers['x-sumoer-device'], request.headers['x-sumoer-access'],
        value === undefined ? undefined : Number(value), request.headers['x-sumoer-route'], abort.signal);
      if (!response.destroyed && !response.writableEnded) response.json(result);
    } catch (failure) { respondError(response, failure); }
    finally { request.off('aborted', cancel); response.off('close', cancel); }
  });
  app.post('/api/lan-host/devices/select', async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (!checks.localAllowed(request)) { response.status(403).json({ error: 'device_local_only' }); return; }
    try { await links.select(request.body?.id); response.json({ ok: true, ...links.snapshot() }); }
    catch (failure) { respondError(response, failure); }
  });
}
