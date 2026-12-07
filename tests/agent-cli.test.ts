import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { writeAgentLauncher } from '../scripts/write-flutter-agent-launcher.mjs';

const { parseArgs, execute, request, verifyInstallation } = createRequire(import.meta.url)('../scripts/sumoer-agent.cjs');
const roots: string[] = [], servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  for (const root of roots.splice(0)) {
    expect(path.resolve(root).startsWith(path.join(os.tmpdir(), 'sumoer-agent-cli-'))).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
function install() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sumoer-agent-cli-')); roots.push(root);
  fs.mkdirSync(path.join(root, 'data')); fs.mkdirSync(path.join(root, 'agent'));
  fs.writeFileSync(path.join(root, 'sumoer.exe'), 'owned-native-fixture');
  fs.writeFileSync(path.join(root, 'data/app.so'), 'owned-dart-fixture');
  writeAgentLauncher(root, '19.1.0');
  return { root, options: parseArgs(['status', '--exe', path.join(root, 'sumoer.exe'), '--user-data-dir', root, '--timeout-ms', '1000']) };
}
type Fixture = ReturnType<typeof install>;
async function endpoint(f: Fixture, result: Record<string, unknown> = {}, behavior?: (command: string, response: http.ServerResponse) => boolean) {
  const instanceId = crypto.randomUUID(), token = crypto.randomBytes(32).toString('base64url');
  const commands: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    expect(req.headers.authorization).toBe(`Bearer ${token}`);
    expect(req.url).toBe('/v1/command'); expect(req.method).toBe('POST');
    let body = ''; req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const command = JSON.parse(body); commands.push(command);
      expect(command.instanceId).toBe(instanceId);
      if (behavior?.(command.command, res)) return;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, instanceId, pid: process.pid, version: '19.1.0', result }));
    });
  });
  servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address(); if (!address || typeof address === 'string') throw Error('No fixture port');
  const record = { format: 1, pid: process.pid, instanceId, token, executable: f.options.executable, version: '19.1.0', port: address.port };
  const publish = () => fs.writeFileSync(path.join(f.root, 'agent/instance.json'), JSON.stringify(record));
  return { record, commands, publish };
}
describe('installed Flutter Agent CLI', () => {
  it('does not start or raise an existing authenticated instance', async () => {
    const f = install(), service = await endpoint(f, { connected: true }); service.publish();
    let launches = 0;
    const value = await execute({ ...f.options, command: 'start' }, { spawn: () => { launches++; } });
    expect(value.result.connected).toBe(true); expect(launches).toBe(0);
    expect(service.commands.map(c => c.command)).toEqual(['status']);
  });
  it('starts the verified executable once, hidden, with an explicit working directory', async () => {
    const f = install(), service = await endpoint(f, { connected: true });
    const launches: unknown[][] = [];
    const value = await execute({ ...f.options, command: 'start' }, { spawn: (...args: unknown[]) => { launches.push(args); service.publish(); return { once() {}, unref() {} }; } });
    expect(value.instanceId).toBe(service.record.instanceId); expect(launches).toHaveLength(1);
    expect(launches[0][0]).toBe(f.options.executable);
    expect(launches[0][1]).toEqual(['--background', `--sumoer-user-data-dir=${f.root}`]);
    expect(launches[0][2]).toMatchObject({ windowsHide: true, detached: true, cwd: f.root, stdio: 'ignore' });
  });
  it('rejects a changed executable or AOT payload before any launch', async () => {
    const f = install(); fs.writeFileSync(path.join(f.root, 'data/app.so'), 'unexpected-payload');
    let launched = false;
    await expect(execute({ ...f.options, command: 'start' }, { spawn: () => { launched = true; } })).rejects.toMatchObject({ code: 'PAYLOAD_MISMATCH' });
    expect(launched).toBe(false);
  });
  it('does not treat a successful HTTP response as connected/rendered acceptance', async () => {
    const f = install(); const service = await endpoint(f, { connected: false, startup: { phase: 'ready' }, renderer: { bound: true, firstFrame: true, native: { firstFrame: true }, errorCount: 0 } }); service.publish();
    const value = await execute({ ...f.options, command: 'check' });
    expect(value.ok).toBe(false); expect(value.error.code).toBe('ACCEPTANCE_FAILED');
    expect(service.commands[0].command).toBe('diagnose');
  });
  it('requires both native and Dart frames and zero renderer errors', async () => {
    const f = install(); const state = { connected: true, startup: { phase: 'ready' }, renderer: { bound: true, firstFrame: true, native: { firstFrame: false }, errorCount: 0 } };
    const service = await endpoint(f, state); service.publish();
    expect((await execute({ ...f.options, command: 'check' })).check.passed).toBe(false);
    state.renderer.native.firstFrame = true;
    expect((await execute({ ...f.options, command: 'check' })).check.passed).toBe(true);
    state.renderer.errorCount = 1;
    expect((await execute({ ...f.options, command: 'check' })).check.passed).toBe(false);
  });
  it('refuses an instance record for another installation', async () => {
    const f = install(), service = await endpoint(f); service.publish();
    fs.writeFileSync(path.join(f.root, 'agent/instance.json'), JSON.stringify({ ...service.record, executable: path.join(f.root, 'other/sumoer.exe') }));
    await expect(execute(f.options)).rejects.toMatchObject({ code: 'INSTANCE_MISMATCH' });
    expect(service.commands).toHaveLength(0);
  });
  it('never forwards server exception text or secret-bearing error details', async () => {
    const f = install(), service = await endpoint(f, {}, (_, res) => { res.statusCode = 409; res.end(JSON.stringify({ ok: false, error: { code: 'busy', message: 'PRIVATE_TOKEN_IN_EXCEPTION', stack: 'PRIVATE_BODY' } })); return true; }); service.publish();
    try { await execute({ ...f.options, command: 'shutdown' }); throw Error('Expected busy'); }
    catch (error) { expect(error).toMatchObject({ code: 'busy' }); expect(String(error)).not.toContain('PRIVATE'); }
  });
  it('rejects redirects and mismatched response identity', async () => {
    const f = install(), redirect = await endpoint(f, {}, (_, res) => { res.statusCode = 302; res.setHeader('Location', 'https://example.invalid'); res.end('{}'); return true; });
    await expect(request(redirect.record, 'status', {}, 1000)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    const mismatch = await endpoint(f, {}, (_, res) => { res.end(JSON.stringify({ ok: true, version: '19.1.0', pid: process.pid, instanceId: 'wrong' })); return true; });
    await expect(request(mismatch.record, 'status', {}, 1000)).rejects.toMatchObject({ code: 'INSTANCE_MISMATCH' });
  });
  it('waits for a graceful exit without sending a kill signal', async () => {
    const f = install(); let running = true;
    const service = await endpoint(f, {}, () => { running = false; return false; }); service.publish();
    const value = await execute({ ...f.options, command: 'shutdown' }, { isAlive: () => running });
    expect(value.processExited).toBe(true); expect(service.commands[0].command).toBe('shutdown');
  });
  it('does not infer readiness from a stale process record', async () => {
    const f = install(), service = await endpoint(f); service.publish();
    await expect(execute(f.options, { isAlive: () => false })).rejects.toMatchObject({ code: 'NOT_RUNNING' });
    expect(service.commands).toHaveLength(0);
  });
  it('uses the real application navigation argument without exposing arbitrary controls', async () => {
    const f = install(), service = await endpoint(f, { view: 'settings' }); service.publish();
    await execute({ ...f.options, command: 'navigate', view: 'settings' });
    expect(service.commands[0]).toMatchObject({ command: 'ui.navigate', page: 'settings' });
    expect(service.commands[0]).not.toHaveProperty('view');
  });
  it('validates command boundaries and expected release versions', () => {
    expect(() => parseArgs(['chat-send'])).toThrow(); expect(() => parseArgs(['navigate', '--view', 'owner'])).toThrow();
    const f = install(); expect(() => verifyInstallation({ ...f.options, expectedVersion: '19.0.0' })).toThrow();
    expect(fs.readFileSync(path.join(f.root, 'sumoer-agent.cmd'), 'utf8')).toContain('backend\\scripts\\sumoer-agent.cjs');
  });
});
