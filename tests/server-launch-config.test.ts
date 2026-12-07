import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
// Runtime launcher is intentionally plain Node ESM, usable without tsx.
// @ts-ignore
import { loadServerConfig, acquireServerLease } from '../scripts/server-config.mjs';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, {recursive:true, force:true}); });
function fixture(extra = '') {
  const root = mkdtempSync(join(tmpdir(), 'voice-companion-server-config-')); roots.push(root);
  const envPath = join(root, 'private.env');
  writeFileSync(envPath, `SUMOER_ACCESS_TOKEN=${'s'.repeat(48)}\nSUMOER_TRUSTED_ORIGINS=https://voice.example.test\n${extra}`);
  return { root, envPath, env: { SUMOER_ENV_PATH: envPath, SUMOER_DATA_DIR: join(root, 'data') } };
}
it('requires an explicit private file and absolute data directory, without desktop fallback', () => {
  expect(() => loadServerConfig({}, process.cwd())).toThrow('SUMOER_ENV_PATH');
  const f = fixture();
  expect(() => loadServerConfig({...f.env, SUMOER_DATA_DIR:'relative'}, process.cwd())).toThrow('SUMOER_DATA_DIR');
  expect(() => loadServerConfig({...f.env, SUMOER_ENV_PATH:'relative.env'}, process.cwd())).toThrow('SUMOER_ENV_PATH');
});
it('pins server mode and all database paths, validates persistent pairing before writes', () => {
  const f = fixture();
  const env = loadServerConfig({...f.env, SUMOER_RUNTIME_MODE:'desktop'}, process.cwd());
  expect(env.SUMOER_RUNTIME_MODE).toBe('server');
  expect(env.SUMOER_LISTEN_HOST).toBe('127.0.0.1');
  expect(env.SUMOER_LAN_ENABLED).toBe('1');
  expect(env.SUMOER_MEM0_VECTORS).toBe(join(f.env.SUMOER_DATA_DIR, 'mem0-vectors.db'));
  writeFileSync(f.envPath, 'SUMOER_ACCESS_TOKEN=short\nSUMOER_TRUSTED_ORIGINS=https://voice.example.test');
  expect(() => loadServerConfig(f.env, process.cwd())).toThrow('SUMOER_ACCESS_TOKEN');
});
it('rejects non-HTTPS origins, malformed ports, foreign DB overrides and legacy import paths', () => {
  const f = fixture();
  for (const origin of ['', 'http://voice.example.test', 'https://voice.example.test/path', 'https://user:pass@voice.example.test']) {
    expect(() => loadServerConfig({...f.env, SUMOER_TRUSTED_ORIGINS:origin}, process.cwd())).toThrow('SUMOER_TRUSTED_ORIGINS');
  }
  for (const port of ['NaN','-1','65536','1.5','']) expect(() => loadServerConfig({...f.env,SUMOER_PORT:port},process.cwd())).toThrow('SUMOER_PORT');
  expect(() => loadServerConfig({...f.env,SUMOER_MEM0_HISTORY:join(f.root,'other.db')},process.cwd())).toThrow('SUMOER_MEM0_HISTORY');
  expect(() => loadServerConfig({...f.env,SUMOER_LEGACY_CONVERSATIONS:'other.db'},process.cwd())).toThrow('SUMOER_LEGACY_CONVERSATIONS');
});
it('rejects the installed desktop store even when explicitly configured', () => {
  const f = fixture();
  const desktop = join(f.root,'.sumoer-companion','data'); mkdirSync(desktop,{recursive:true});
  expect(() => loadServerConfig({...f.env,SUMOER_DATA_DIR:desktop},process.cwd())).toThrow('桌面');
});
it('pins diagnostics inside the independent store and rejects stale desktop overrides', () => {
  const f=fixture();
  expect(loadServerConfig(f.env,process.cwd()).SUMOER_DIAGNOSTICS_DIR).toBe(join(f.env.SUMOER_DATA_DIR,'diagnostics'));
  expect(()=>loadServerConfig({...f.env,SUMOER_DIAGNOSTICS_DIR:join(f.root,'outside')},process.cwd())).toThrow('SUMOER_DIAGNOSTICS_DIR');
});
it('holds an OS-backed exclusive store lease independent of container process IDs', () => {
  const f=fixture();mkdirSync(f.env.SUMOER_DATA_DIR);
  const first=acquireServerLease(f.env.SUMOER_DATA_DIR);
  expect(()=>acquireServerLease(f.env.SUMOER_DATA_DIR)).toThrow();
  first.release();
  const replacement=acquireServerLease(f.env.SUMOER_DATA_DIR);replacement.release();
});
