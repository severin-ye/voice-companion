import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyEasyTierFiles } from './prepare-easytier.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.resolve(process.argv[2] || '');
if (!process.argv[2]) throw new Error('An explicit staging directory is required');
verifyEasyTierFiles('Windows', root);
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if(fs.existsSync(target)) {
  const previous=JSON.parse(fs.readFileSync(path.join(target,'package.json'),'utf8'));
  if(!process.argv.includes('--resume') || previous.name!==pkg.name || previous.version!==pkg.version) throw new Error('Refusing to overwrite an unrelated staging directory');
}
const roots = ['better-sqlite3', 'dotenv', 'express', 'mem0ai', 'mdast-util-from-markdown',
  'mdast-util-gfm', 'micromark-extension-gfm', 'ws', 'zod', 'openai', 'pg', 'selfsigned'];
fs.mkdirSync(target, { recursive: true });
const easyTierTarget = path.join(target, 'vendor/easytier/windows');
fs.mkdirSync(easyTierTarget, { recursive: true });
for (const name of ['easytier-core.exe', 'Packet.dll', 'LICENSE-EasyTier-LGPL-3.0.txt']) {
  fs.copyFileSync(path.join(root, 'vendor/easytier/windows', name), path.join(easyTierTarget, name));
}
fs.cpSync(path.join(root, 'vendor/easytier/windows/source'), path.join(easyTierTarget, 'source'), { recursive: true });
verifyEasyTierFiles('Windows', target);
fs.cpSync(path.join(root, 'dist-server'), path.join(target, 'dist-server'), { recursive: true });
for (const name of [
  'config/persona/sumoer.md', 'config/memory/initial-memory.txt',
  'LICENSE', 'THIRD_PARTY_NOTICES.md', 'server/growth/dsh-fish.LICENSE',
]) {
  const destination = path.join(target, name);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(path.join(root, name), destination);
}
fs.mkdirSync(path.join(target, 'scripts'),{recursive:true});
fs.copyFileSync(path.join(root, 'scripts/flutter-backend.cjs'), path.join(target, 'scripts/flutter-backend.cjs'));
fs.copyFileSync(path.join(root, 'scripts/restore-memory-backup.cjs'), path.join(target, 'scripts/restore-memory-backup.cjs'));
fs.copyFileSync(path.join(root, 'scripts/read-memory-backup.cjs'), path.join(target, 'scripts/read-memory-backup.cjs'));
fs.copyFileSync(path.join(root, 'scripts/sumoer-agent.cjs'), path.join(target, 'scripts/sumoer-agent.cjs'));
fs.mkdirSync(path.join(target, 'desktop'),{recursive:true});
for (const name of ['service-instance', 'formal-data-root', 'formal-data-guard', 'data-backup', 'runtime-env', 'runtime-record', 'backend-writer-lease', 'memory-restore', 'memory-view']) {
  fs.copyFileSync(path.join(root, `desktop/${name}.cjs`), path.join(target, `desktop/${name}.cjs`));
}
fs.copyFileSync(process.execPath, path.join(target, 'node.exe'));
fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version,
  private: true, type: 'module', dependencies: Object.fromEntries(roots.map(name => [name, pkg.dependencies[name]])) }, null, 2));
const copied = new Set();
function locate(name, from) {
  for (let dir = from;; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (dir === root || dir === path.dirname(dir)) return null;
  }
}
function copy(name, from, optional = false) {
  const source = locate(name, from);
  if (!source) { if (optional) return; throw new Error(`Missing dependency: ${name}`); }
  if (copied.has(source)) return;
  const relative = path.relative(root, source);
  if (relative.startsWith('..') || !relative.startsWith('node_modules' + path.sep)) throw new Error(`Dependency outside workspace: ${name} at ${relative}`);
  copied.add(source);
  fs.cpSync(source, path.join(target, relative), { recursive: true, filter: value => {
    const basename = path.basename(value);
    return basename !== 'node_modules' && !/^\.env(?:\.|$)/iu.test(basename);
  } });
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  for (const dep of Object.keys(manifest.dependencies || {})) copy(dep, source, dep in (manifest.optionalDependencies || {}));
  for (const dep of Object.keys(manifest.optionalDependencies || {})) copy(dep, source, true);
  for (const dep of Object.keys(manifest.peerDependencies || {})) copy(dep, source, manifest.peerDependenciesMeta?.[dep]?.optional === true);
}
for (const name of roots) copy(name, root);
console.log(`Staged ${copied.size} backend packages; Electron and React are excluded from runtime roots.`);
