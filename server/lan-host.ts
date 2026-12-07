import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Express } from 'express';
import { generate } from 'selfsigned';
import { createAccessPolicy, isLocalControlRequest, type AccessSelection } from './access.js';
import { EASYTIER_ORIGIN_IP, type EasyTierRuntime, type EasyTierPairing } from './easytier-runtime.js';
import { DeviceLinks } from './device-links.js';

export const AUTOMATIC_ORIGIN = 'https://10.144.144.1:8443';
type HostPairing = { token: string; networkName: string; networkSecret: string; port: number };

export type LanHostStatus = { enabled: boolean; phoneConnected: boolean; phoneTransport?: 'bluetooth' | 'lan' | 'public' | 'unknown'; lastPhoneActivityAt?: number; callState: 'idle' | 'connecting' | 'active' | 'reconnecting'; sessions: { id: string; connected: boolean }[]; port?: number; connections?: number; activeCalls?: number; credentials: { origin: string; credential: string; kind?: 'easytier' | 'automatic' }[]; error?: string; remote?: ReturnType<EasyTierRuntime['status']> };
export function privateLanAddresses(): string[] {
  return [...new Set(Object.values(networkInterfaces()).flatMap(entries => (entries || []).filter(entry => entry.family === 'IPv4' && !entry.internal && isPrivateIpv4(entry.address)).map(entry => entry.address)))];
}
function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  return parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255) && (parts[0] === 10 || parts[0] === 192 && parts[1] === 168 || parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31);
}

/** Transport leases are temporary; pinned computer/device identities persist. */
export class LanHost {
  private server?: Server;
  private sockets = new Set<Duplex>();
  private tlsSockets = new WeakSet<Duplex>();
  private secureSockets = new Set<Duplex>();
  private selection?: AccessSelection;
  private bootstrap?: AccessSelection;
  private pairing?: HostPairing;
  readonly devices?: DeviceLinks;
  private origins: string[] = [];
  private fingerprint = '';
  private remotePairing?: EasyTierPairing;
  private lanOrigins: string[] = [];
  private error?: string;
  private queue: Promise<unknown> = Promise.resolve();
  private lastPhoneActivity?: number;
  private lastTransport?: 'bluetooth' | 'lan' | 'public';
  private lastTransportAt?: number;
  constructor(private readonly options: { app: Express; dataDir: string; attachVoice: (server: Server, authorize: (request: IncomingMessage) => boolean) => void; addresses?: () => string[]; activeCalls?: () => number; sessions?: () => LanHostStatus['sessions']; voiceClients?: () => number; automaticTransport?: boolean; deviceState?: { load: () => string | undefined; save: (value: string) => void; onTakeover: () => Promise<void> }; remote?: Pick<EasyTierRuntime, 'available' | 'status' | 'start' | 'stop'> }) {
    if (options.deviceState) this.devices = new DeviceLinks({ ...options.deviceState, endpoints: () => ({ lanOrigins: this.lanOrigins, ...(this.remotePairing ? { remote: this.remotePairing } : {}) }) });
  }
  boundaryAllowed = (request: IncomingMessage): boolean => this.tlsSockets.has(request.socket) && Boolean(this.bootstrap?.policy.boundaryAllowed(request));
  bootstrapAllowed = (request: IncomingMessage): boolean => this.tlsSockets.has(request.socket) && Boolean(this.bootstrap?.policy.authorized(request));
  accessFor = (request: IncomingMessage): AccessSelection | undefined => {
    let selection = this.tlsSockets.has(request.socket) ? this.selection : undefined;
    if (selection && this.devices?.hasDevices()) {
      // Bootstrap only probes identity/enrolls; it cannot read conversation data.
      if (request.url?.split('?')[0] === '/api/connection' && this.bootstrapAllowed(request)) selection = this.bootstrap;
      else selection = { token: this.bootstrap!.token, policy: createAccessPolicy(this.bootstrap!.token, this.options.automaticTransport ? 8443 : (this.server!.address() as import('node:net').AddressInfo).port, {}, { tlsOnly: true, origins: this.origins, credentialMatches: value => this.devices!.selectedMatches(value) }) };
    }
    // The existing permission policy is the source of truth. Plain desktop requests,
    // invalid credentials and TCP probes cannot renew this ephemeral phone lease.
    if (selection?.policy.authorized(request)) {
      try {
        const hostname = new URL(`https://${request.headers.host}`).hostname;
        if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
          this.lastPhoneActivity = Date.now();
          const route = request.headers['x-sumoer-route'];
          if (route === 'bluetooth' || route === 'lan' || route === 'public') {
            this.lastTransport = route; this.lastTransportAt = this.lastPhoneActivity;
          }
        }
      } catch { /* malformed hosts cannot count as presence */ }
    }
    return selection;
  };
  authorized = (request: IncomingMessage): boolean => Boolean(this.accessFor(request)?.policy.authorized(request));
  status(): LanHostStatus {
    const address = this.server?.address();
    const port = address && typeof address !== 'string' ? address.port : undefined;
    const sessions = port ? (this.options.sessions?.() ?? []).map(({ id, connected }) => ({ id, connected })) : [];
    const voiceClients = port ? this.options.voiceClients?.() ?? 0 : 0;
    const hasConnectedSession = sessions.some(session => session.connected);
    const deviceStatus = this.devices?.snapshot();
    const selectedDevice = deviceStatus?.devices.find(item => item.selected);
    const phoneConnected = Boolean(port && (this.devices?.hasDevices() ? selectedDevice?.reachable : voiceClients > 0 || hasConnectedSession || this.lastPhoneActivity !== undefined && Date.now() - this.lastPhoneActivity < 18_000));
    const callState: LanHostStatus['callState'] = hasConnectedSession ? 'active' : sessions.length ? 'reconnecting' : voiceClients > 0 ? 'connecting' : 'idle';
    const credentials: LanHostStatus['credentials'] = port && this.selection ? this.lanOrigins.map(origin => ({ origin, credential: 'sumoer-lan-v1:' + Buffer.from(JSON.stringify({ origin, token: this.selection!.token, certificateSha256: this.fingerprint })).toString('base64url') })) : [];
    if (port && this.selection && this.remotePairing) credentials.unshift({ origin: this.remotePairing.origin, kind: 'easytier', credential: 'sumoer-easytier-v1:' + Buffer.from(JSON.stringify({ ...this.remotePairing, lanOrigins: this.lanOrigins, token: this.selection.token, certificateSha256: this.fingerprint })).toString('base64url') });
    if (port && this.selection && this.options.automaticTransport) {
      const origin = AUTOMATIC_ORIGIN;
      const remote = this.remotePairing;
      const data = { origin, token: this.selection.token, certificateSha256: this.fingerprint, lanOrigins: this.lanOrigins, ...(remote ? { remote } : {}) };
      credentials.unshift({ origin, kind: 'automatic', credential: 'sumoer-connect-v1:' + Buffer.from(JSON.stringify(data)).toString('base64url') });
    }
    const phoneTransport = selectedDevice?.reachable && selectedDevice.route ? selectedDevice.route : this.lastTransportAt !== undefined && Date.now() - this.lastTransportAt < 18_000 ? this.lastTransport : 'unknown';
    return { enabled: Boolean(port), phoneConnected, ...(deviceStatus ? deviceStatus : {}), ...(port ? { phoneTransport } : {}), ...(this.lastPhoneActivity !== undefined ? { lastPhoneActivityAt: this.lastPhoneActivity } : {}), callState, sessions, ...(port ? { port, connections: this.sockets.size, activeCalls: this.options.activeCalls?.() ?? 0 } : {}), credentials, ...(this.error ? { error: this.error } : {}), ...(this.options.remote ? { remote: this.options.remote.status() } : {}) };
  }
  setEnabled(enabled: boolean): Promise<LanHostStatus> { return this.serialize(async () => { if (!enabled && (this.options.activeCalls?.() ?? 0) > 0) return { ...this.status(), error: '请先在手机上挂断通话，再切换模式' }; if (enabled && !this.server) await this.enable(); else if (!enabled) { await this.disable(); this.error = undefined; } return this.status(); }); }
  rotate(): Promise<LanHostStatus> { return this.serialize(async () => { if ((this.options.activeCalls?.() ?? 0) > 0) return { ...this.status(), error: '请先在手机上挂断通话，再更新凭证' }; const enabled = Boolean(this.server); await this.disable(); if (enabled) await this.enable(); return this.status(); }); }
  close(): Promise<void> { return this.serialize(() => this.disable()); }
  disconnectPhone(except?: Duplex): void {
    for (const socket of this.secureSockets) if (socket !== except) socket.destroy();
    this.lastPhoneActivity = undefined; this.lastTransport = undefined; this.lastTransportAt = undefined;
  }
  private serialize<T>(action: () => Promise<T>): Promise<T> { const pending = this.queue.then(action); this.queue = pending.catch(() => {}); return pending; }
  private async savePairing(): Promise<void> {
    const file = join(this.options.dataDir, 'lan-host', 'pairing.json');
    const temporary = file + '.tmp-' + randomBytes(6).toString('hex');
    try { await writeFile(temporary, JSON.stringify(this.pairing), {flag:'wx',mode:0o600}); await rename(temporary, file); }
    finally { await rm(temporary,{force:true}); }
  }
  private async certificate(addresses: string[]) {
    const directory = join(this.options.dataDir, 'lan-host');
    const file = join(directory, 'identity.json');
    await mkdir(directory, { recursive: true });
    try {
      const identity = JSON.parse(await readFile(file, 'utf8')) as { key: string; cert: string };
      if (typeof identity.key !== 'string' || typeof identity.cert !== 'string') throw new Error('invalid identity');
      new X509Certificate(identity.cert);
      return identity;
    } catch (error) {
      // A damaged identity must not silently replace the certificate pinned on a phone.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const result = await generate([{ name: 'commonName', value: 'Sumoer LAN' }], { keySize: 2048, algorithm: 'sha256', notAfterDate: new Date(Date.now() + 10 * 365 * 86400_000), extensions: [{ name: 'basicConstraints', cA: false }, { name: 'keyUsage', digitalSignature: true, keyEncipherment: true }, { name: 'extKeyUsage', serverAuth: true }, { name: 'subjectAltName', altNames: addresses.map(ip => ({ type: 7 as const, ip })) }] });
    const identity = { key: result.private, cert: result.cert };
    await writeFile(file, JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
    return identity;
  }
  private async enable(): Promise<void> {
    this.error = undefined;
    try {
      this.devices?.reopen();
      const lanAddresses = [...new Set((this.options.addresses || privateLanAddresses)())].filter(ip => !this.options.remote?.available() || ip !== EASYTIER_ORIGIN_IP);
      const addresses = [...new Set([...lanAddresses, ...(this.options.automaticTransport || this.options.remote?.available() ? [EASYTIER_ORIGIN_IP] : [])])];
      if (!addresses.length) throw new Error('NO_PRIVATE_ADDRESS');
      const identity = await this.certificate(addresses);
      if (this.options.automaticTransport) {
        const path = join(this.options.dataDir, 'lan-host', 'pairing.json');
        try {
          const stored = JSON.parse(await readFile(path, 'utf8')) as HostPairing;
          if (!/^[A-Za-z0-9_-]{43}$/.test(stored.token) || !/^sumoer-[a-f0-9]{32}$/.test(stored.networkName) || !/^[A-Za-z0-9_-]{43}$/.test(stored.networkSecret) || !Number.isInteger(stored.port) || stored.port < 0 || stored.port > 65535) throw new Error('INVALID_PAIRING');
          this.pairing = stored;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          this.pairing = { token: randomBytes(32).toString('base64url'), networkName: 'sumoer-' + randomBytes(16).toString('hex'), networkSecret: randomBytes(32).toString('base64url'), port: 0 };
          await writeFile(path, JSON.stringify(this.pairing), { flag: 'wx', mode: 0o600 });
        }
      }
      this.fingerprint = createHash('sha256').update(new X509Certificate(identity.cert).raw).digest('hex');
      const server = createServer({ key: identity.key, cert: identity.cert, minVersion: 'TLSv1.2' }, this.options.app);
      this.server = server;
      server.on('connection', socket => { this.sockets.add(socket); socket.once('close', () => this.sockets.delete(socket)); });
      server.on('secureConnection', socket => { this.tlsSockets.add(socket); this.secureSockets.add(socket); socket.once('close', () => this.secureSockets.delete(socket)); });
      const listen = (preferred: number) => new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(preferred, '0.0.0.0', () => { server.removeListener('error', reject); resolve(); }); });
      try { await listen(this.pairing?.port ?? 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || !this.pairing?.port) throw error; await listen(0); }
      const port = (server.address() as import('node:net').AddressInfo).port;
      if (this.pairing) { this.pairing.port = port; await this.savePairing(); }
      this.origins = [...new Set([...addresses.map(ip => `https://${ip}:${port}`), ...(this.options.automaticTransport ? [AUTOMATIC_ORIGIN] : [])])];
      this.lanOrigins = lanAddresses.map(ip => `https://${ip}:${port}`);
      const token = this.pairing?.token ?? randomBytes(32).toString('base64url');
      const policy = createAccessPolicy(token, this.options.automaticTransport ? 8443 : port, { SUMOER_LAN_ENABLED: '1', SUMOER_TRUSTED_ORIGINS: this.origins.join(',') }, { tlsOnly: true, origins: this.origins });
      this.selection = { policy, token };
      this.bootstrap = this.selection;
      this.options.attachVoice(server, this.authorized);
      this.remotePairing = await this.options.remote?.start(port, this.pairing);
      if (!this.lanOrigins.length && !this.remotePairing && !this.options.automaticTransport) throw new Error('NO_PRIVATE_ADDRESS');
      server.on('error', () => { this.error = '局域网入口发生错误，请关闭后重新开启。'; void this.close(); });
    } catch (error) {
      await this.disable();
      this.error = (error as Error).message === 'NO_PRIVATE_ADDRESS' ? '未找到局域网 IPv4 地址，请先连接同一 Wi-Fi 或有线网络再重试。' : '无法开启局域网 HTTPS。请检查用户数据目录可写、网络可用后重试；未修改防火墙或系统证书。';
    }
  }
  private async disable(): Promise<void> {
    const server = this.server;
    this.devices?.close();
    this.server = undefined; this.selection = undefined; this.bootstrap = undefined; this.origins = []; this.lanOrigins = []; this.remotePairing = undefined; this.lastPhoneActivity = undefined; this.lastTransport = undefined; this.lastTransportAt = undefined;
    await this.options.remote?.stop();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.secureSockets.clear();
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

export function installLanHostControls(app: Express, host: LanHost, desktopMode = true): void {
  app.use('/api/lan-host', (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    if (!desktopMode || !isLocalControlRequest(request)) { response.status(403).json({ error: '仅允许本机管理局域网入口' }); return; }
    next();
  });
  app.get('/api/lan-host', (_request, response) => response.json(host.status()));
  app.put('/api/lan-host', async (request, response) => {
    if (typeof request.body?.enabled !== 'boolean') { response.status(400).json({ error: 'enabled 必须为布尔值' }); return; }
    const status = await host.setEnabled(request.body.enabled); response.status(status.error ? (status.enabled ? 409 : 503) : 200).json(status);
  });
  app.post('/api/lan-host/rotate', async (_request, response) => { const status = await host.rotate(); response.status(status.error ? (status.enabled ? 409 : 503) : 200).json(status); });
}
