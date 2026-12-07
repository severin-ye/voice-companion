import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
// Plain Node ESM is deliberately executable without a TypeScript loader.
// @ts-ignore
import { buildServerRelease } from '../scripts/build-server-release.mjs';

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'sumoer-package-')); roots.push(root);
  const files = {
    'package.json': JSON.stringify({ name: 'sumoer-companion', version: '13.1.0', type: 'module' }),
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, version: '13.1.0', packages: { '': { version: '13.1.0' } } }),
    'LICENSE': 'project license',
    'THIRD_PARTY_NOTICES.md': 'notices',
    'server/growth/dsh-fish.LICENSE': 'upstream license',
    'dist-server/server/index.js': '// compiled server',
    'dist-server/shared/config.js': '// shared',
    'config/persona/sumoer.md': 'default persona',
    'config/memory/initial-memory.txt': 'default seed',
    'scripts/start-server.mjs': '// launcher',
    'scripts/server-config.mjs': '// config',
    'scripts/server-check.mjs': '// health',
    'scripts/owner-prompt.mjs': '// owner tool',
    'desktop/backend-writer-lease.cjs': '// lock',
    'docs/服务器独立部署.md': 'deployment',
    'docs/年龄与亲密设定.md': 'owner config contract',
    'deploy/Dockerfile': 'FROM node:24-bookworm-slim',
    'deploy/compose.yaml': 'services: {}',
    'deploy/Caddyfile': 'example.com {}',
    'deploy/sumoer.service': '[Service]',
    'deploy/server.env.example': 'SUMOER_ACCESS_TOKEN=',
    'web/usage/index.html':'usage-page',
    'web/usage/calendar.css':'/* calendar */',
    'web/usage/calendar.js':'// calendar',
    'web/usage/legacy.html':'legacy usage',
    'web/usage/dashboard.css':'/* usage styles */',
    'web/usage/dashboard.js':'// usage app',
    '.env': 'PRIVATE_SECRET_CANARY',
    'config/persona/local-private.md': 'PRIVATE_SECRET_CANARY',
    'dist-server/private.sqlite': 'PRIVATE_SECRET_CANARY',
    'node_modules/better-sqlite3/build/Release/better_sqlite3.node': 'Windows native',
    'dist/index.html': 'legacy web',
    'desktop/sumoer.exe': 'Windows binary',
    'deploy/server.env': 'PRIVATE_SECRET_CANARY',
  };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true }); await writeFile(join(root, name), content);
  }
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
describe('server release whitelist', () => {
  it('archives only runtime files and verifies version, manifest and SHA256', async () => {
    const root = await fixture();
    const result = await buildServerRelease({ root });
    expect(result.archivePath).toBe(join(root, 'release/server-13.1.0/voice-companion-server-13.1.0.tar.gz'));
    const output = join(root, 'unpacked'); await mkdir(output);
    execFileSync('tar', ['-xzf', result.archivePath, '-C', output]);
    const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
    expect(manifest.version).toBe('13.1.0');
    expect(manifest.apiOnly).toBe(false);
    for(const path of ['web/usage/calendar.css','web/usage/calendar.js','web/usage/legacy.html']) expect(manifest.files.map((f:{path:string})=>f.path)).toContain(path);
    expect(manifest.files.map((f:{path:string})=>f.path)).toContain('web/usage/dashboard.js');
    expect(manifest.files.map((file: { path: string }) => file.path)).toContain('dist-server/server/index.js');
    for (const forbidden of ['.env', 'dist/index.html', 'deploy/server.env', 'config/persona/local-private.md', 'dist-server/private.sqlite']) {
      expect(manifest.files.map((file: { path: string }) => file.path)).not.toContain(forbidden);
    }
    for (const file of manifest.files) {
      const data = await readFile(join(output, file.path));
      expect(data.toString()).not.toContain('PRIVATE_SECRET_CANARY');
      expect(createHash('sha256').update(data).digest('hex')).toBe(file.sha256);
      expect(data.length).toBe(file.bytes);
    }
    const digest = createHash('sha256').update(await readFile(result.archivePath)).digest('hex');
    expect(await readFile(result.checksumPath, 'utf8')).toBe(`${digest}  voice-companion-server-13.1.0.tar.gz\n`);
    expect(await readdir(output)).not.toContain('node_modules');
  });
  it('fails before publishing when the compiled entry or launcher is absent', async () => {
    const root = await fixture(); await rm(join(root, 'dist-server/server/index.js'));
    await expect(buildServerRelease({ root })).rejects.toThrow(/dist-server\/server\/index.js/);
    await expect(readdir(join(root, 'release'))).rejects.toThrow();
  });
  it('rejects links inside runtime trees instead of following private inputs', async () => {
    const root = await fixture();
    const { symlink } = await import('node:fs/promises');
    await symlink(join(root, 'config'), join(root, 'dist-server/leak'), 'junction');
    await expect(buildServerRelease({ root })).rejects.toThrow(/link/i);
  });
  it('preserves existing artifacts rather than replacing an already published version', async () => {
    const root = await fixture(); const result = await buildServerRelease({ root });
    const before = await readFile(result.archivePath);
    await expect(buildServerRelease({ root })).rejects.toThrow(/already exists/);
    expect(await readFile(result.archivePath)).toEqual(before);
  });
  it('rejects inconsistent package versions before creating a release', async () => {
    const root = await fixture();
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ version: '12.0.0' }));
    await expect(buildServerRelease({ root })).rejects.toThrow(/package-lock.json version/);
    await expect(readdir(join(root, 'release'))).rejects.toThrow();
  });
  it('requires the standalone launcher rather than silently publishing a partial bundle', async () => {
    const root = await fixture(); await rm(join(root, 'scripts/server-config.mjs'));
    await expect(buildServerRelease({ root })).rejects.toThrow(/scripts\/server-config.mjs/);
  });
});
