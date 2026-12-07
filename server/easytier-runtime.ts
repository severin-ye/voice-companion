import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const EASYTIER_ORIGIN_IP = '10.144.144.1';
export const EASYTIER_PEERS = ['tcp://public.easytier.cn:11010', 'tcp://us01.225284.xyz:11010'];
type Config = { port: number; networkName: string; networkSecret: string; peers: string[]; rpcPort?: number };
export type EasyTierPairing = { origin: string; networkName: string; networkSecret: string; peers: string[] };

export function easyTierEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set(['systemroot', 'windir', 'path', 'temp', 'tmp', 'userprofile', 'localappdata', 'appdata', 'programdata', 'lang']);
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => allowed.has(key.toLowerCase()) && value !== undefined));
}
export function easyTierConfig(input: Config): string {
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535 || !/^sumoer-[a-f0-9]{32}$/.test(input.networkName)
      || !/^[A-Za-z0-9_-]{32,128}$/.test(input.networkSecret) || input.peers.length > 2 || input.peers.some(peer => !EASYTIER_PEERS.includes(peer))) throw new Error('远程配对配置无效');
  const rpc = input.rpcPort ?? 0;
  if (!Number.isInteger(rpc) || rpc < 0 || rpc > 65535) throw new Error('远程管理端口无效');
  return [
    'instance_name = "sumoer-desktop"', `ipv4 = "${EASYTIER_ORIGIN_IP}"`, 'dhcp = false',
    'listeners = ["tcp://0.0.0.0:0", "udp://0.0.0.0:0"]',
    `tcp_whitelist = ["${input.port}"]`, 'udp_whitelist = ["0"]',
    '[network_identity]', `network_name = ${JSON.stringify(input.networkName)}`, `network_secret = ${JSON.stringify(input.networkSecret)}`,
    ...input.peers.flatMap(uri => ['[[peer]]', `uri = ${JSON.stringify(uri)}`]),
    '[flags]', 'no_tun = true', 'enable_exit_node = false', 'proxy_forward_by_system = false',
    'relay_network_whitelist = ""', 'private_mode = true', 'disable_encryption = false', 'bind_device = false',
  ].join('\n') + '\n';
}

async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as import('node:net').AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
async function listening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    const finish = (value: boolean) => { socket.destroy(); resolve(value); };
    socket.setTimeout(120, () => finish(false)); socket.once('connect', () => finish(true)); socket.once('error', () => finish(false));
  });
}

/** Private application network only: no TUN, system service, exit route or provider credentials. */
export class EasyTierRuntime {
  private child?: ChildProcess;
  private generation = 0;
  private pairing?: EasyTierPairing;
  private error?: string;
  private retry?: NodeJS.Timeout;
  private retries = 0;
  private config?: Config;
  private readonly file: string;
  constructor(private readonly binary: string, directory: string) { this.file = join(directory, 'runtime.toml'); }
  available(): boolean { return process.platform === 'win32' && existsSync(this.binary); }
  status() { return { available: this.available(), running: Boolean(this.child && this.child.exitCode === null), ...(this.error ? { error: this.error } : {}) }; }
  private killOnExit = () => { this.child?.kill(); };
  async start(port: number, identity?: { networkName: string; networkSecret: string }): Promise<EasyTierPairing | undefined> {
    await this.stop();
    if (!this.available()) { this.error = '当前安装缺少 EasyTier 运行核心，局域网连接仍可使用'; return; }
    const generation = this.generation;
    this.pairing = { origin: `https://${EASYTIER_ORIGIN_IP}:${port}`, networkName: identity?.networkName ?? 'sumoer-' + randomBytes(16).toString('hex'), networkSecret: identity?.networkSecret ?? randomBytes(32).toString('base64url'), peers: [...EASYTIER_PEERS] };
    this.config = { port, ...this.pairing, rpcPort: await freeLoopbackPort() };
    this.retries = 0;
    try { await this.launch(generation); return this.pairing; }
    catch { await this.stop(); this.error = 'EasyTier 启动失败，局域网连接仍可使用'; }
  }
  private async launch(generation: number): Promise<void> {
    if (generation !== this.generation || !this.config) throw new Error('cancelled');
    await mkdir(join(this.file, '..'), { recursive: true });
    await writeFile(this.file, easyTierConfig(this.config), { mode: 0o600 });
    if (generation !== this.generation) throw new Error('cancelled');
    const child = spawn(this.binary, ['--config-file', this.file, '--rpc-portal', `127.0.0.1:${this.config.rpcPort}`], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'], env: easyTierEnvironment(process.env) });
    this.child = child;
    process.removeListener('exit', this.killOnExit); process.once('exit', this.killOnExit);
    let failed = false;
    child.once('error', () => { failed = true; });
    child.once('exit', () => {
      if (this.child !== child || generation !== this.generation) return;
      this.child = undefined; this.error = '远程连接核心已停止，正在恢复；局域网仍可使用';
      if (this.retries++ < 3) {
        this.retry = setTimeout(() => { void this.launch(generation).catch(() => { this.error = '远程连接恢复失败，请关闭后重新开启服务器模式'; }); }, [1000, 3000, 8000][this.retries - 1]);
        this.retry.unref();
      }
    });
    for (let attempt = 0; attempt < 60; attempt++) {
      if (generation !== this.generation || failed || child.exitCode !== null) throw new Error('core unavailable');
      if (await listening(this.config!.rpcPort!)) {
        await unlink(this.file);
        this.error = undefined; return;
      }
      await delay(100);
    }
    child.kill(); throw new Error('core timeout');
  }
  async stop(): Promise<void> {
    this.generation++; clearTimeout(this.retry); this.retry = undefined;
    const child = this.child; this.child = undefined; this.pairing = undefined; this.config = undefined; this.error = undefined;
    process.removeListener('exit', this.killOnExit);
    if (child && child.exitCode === null) { child.kill(); await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), delay(2000)]); }
    await unlink(this.file).catch(() => {});
  }
}
