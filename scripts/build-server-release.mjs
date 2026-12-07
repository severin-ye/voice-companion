import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const requiredFiles = [
  'package.json', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
  'server/growth/dsh-fish.LICENSE',
  'config/persona/sumoer.md', 'config/memory/initial-memory.txt',
  'scripts/start-server.mjs', 'scripts/server-config.mjs', 'scripts/server-check.mjs',
  'scripts/owner-prompt.mjs', 'docs/年龄与亲密设定.md',
  'docs/服务器独立部署.md',
  'deploy/Dockerfile', 'deploy/compose.yaml', 'deploy/Caddyfile',
  'deploy/sumoer.service', 'deploy/server.env.example',
  'web/usage/index.html', 'web/usage/dashboard.css', 'web/usage/dashboard.js',
  'web/usage/calendar.css', 'web/usage/calendar.js', 'web/usage/legacy.html',
];
const sha256 = value => createHash('sha256').update(value).digest('hex');

async function regularFile(root, relative) {
  // Inspect every component so even a parent-directory junction cannot escape the whitelist.
  let current = root;
  for (const part of relative.split('/')) {
    current = join(current, part);
    const stat = await lstat(current).catch(() => { throw new Error(`Missing required server file: ${relative}`); });
    if (stat.isSymbolicLink()) throw new Error(`Server release refuses link: ${relative}`);
  }
  if (!(await lstat(current)).isFile()) throw new Error(`Not a regular server file: ${relative}`);
}

async function compiledFiles(root, relative = 'dist-server') {
  const directory = join(root, relative);
  const stat = await lstat(directory).catch(() => { throw new Error('Missing compiled dist-server; run npm run build:server first'); });
  if (stat.isSymbolicLink()) throw new Error(`Server release refuses link: ${relative}`);
  if (!stat.isDirectory()) throw new Error(`Not a server directory: ${relative}`);
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = `${relative}/${entry.name}`;
    if (entry.isSymbolicLink()) throw new Error(`Server release refuses link: ${name}`);
    if (entry.isDirectory()) files.push(...await compiledFiles(root, name));
    else if (entry.isFile() && name.endsWith('.js')) files.push(name);
  }
  return files;
}

export async function buildServerRelease({ root = resolve(dirname(fileURLToPath(import.meta.url)), '..') } = {}) {
  root = resolve(root);
  const files = [...requiredFiles, ...await compiledFiles(root)].sort();
  await regularFile(root, 'dist-server/server/index.js');
  await regularFile(root, 'dist-server/shared/config.js');
  for (const name of files) await regularFile(root, name);
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error('package.json.version must use X.Y.Z');
  const version = pkg.version;
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  if (lock.version !== version || lock.packages?.['']?.version !== version) {
    throw new Error('package-lock.json version must match package.json.version');
  }
  const output = join(root, 'release', `server-${version}`);
  const archiveName = `voice-companion-server-${version}.tar.gz`;
  const archivePath = join(output, archiveName);
  const checksumPath = `${archivePath}.sha256`;
  const manifestPath = join(output, 'manifest.json');
  // Never overwrite an existing release or leave private source files in a staging tree.
  for (const path of [archivePath, checksumPath, manifestPath]) {
    if (await lstat(path).then(() => true, () => false)) throw new Error(`Release already exists: ${path}`);
  }
  const staging = await mkdtemp(join(tmpdir(), 'voice-companion-server-release-'));
  try {
    const manifest = { format: 1, product: 'voice-companion-server', version, runtime: 'node24-linux', apiOnly: false, files: [] };
    for (const name of files) {
      const data = await readFile(join(root, name));
      await mkdir(dirname(join(staging, name)), { recursive: true });
      await writeFile(join(staging, name), data);
      manifest.files.push({ path: name, bytes: data.length, sha256: sha256(data) });
    }
    const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
    await writeFile(join(staging, 'manifest.json'), manifestJson);
    const temporaryArchive = join(staging, 'archive.tar.gz');
    execFileSync('tar', ['-czf', temporaryArchive, '-C', staging, ...files, 'manifest.json'], { stdio: 'pipe' });
    await mkdir(output, { recursive: true });
    await copyFile(temporaryArchive, archivePath, 1 /* COPYFILE_EXCL */);
    await writeFile(checksumPath, `${sha256(await readFile(archivePath))}  ${archiveName}\n`, { flag: 'wx' });
    await writeFile(manifestPath, manifestJson, { flag: 'wx' });
    return { version, archivePath, checksumPath, manifestPath, fileCount: files.length };
  } finally { await rm(staging, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await buildServerRelease())); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
