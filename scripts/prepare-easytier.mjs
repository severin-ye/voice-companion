import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'third_party/easytier/provenance.json'), 'utf8'));
export function verifyEasyTierFiles(platform, base) {
  for (const entry of manifest.artifacts.filter(item => item.platform === platform)) {
    const file = path.join(base, entry.destination);
    const actual = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (actual !== entry.sha256) throw new Error(`EasyTier SHA256 mismatch: ${file}`);
  }
}
export function prepareEasyTier(platform = 'All', runtimeRoot = process.env.SUMOER_EASYTIER_ROOT || path.join(os.homedir(), '.codex/sumoer-dev/easytier', manifest.version)) {
  if (!['Windows', 'Android', 'All'].includes(platform)) throw new Error('Platform must be Windows, Android or All');
  const entries = manifest.artifacts.filter(item => platform === 'All' || item.platform === platform);
  // Validate every input before staging any file; never execute the downloaded core here.
  for (const entry of entries) {
    const file = path.join(runtimeRoot, entry.source);
    const actual = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (actual !== entry.sha256) throw new Error(`EasyTier SHA256 mismatch: ${file}`);
  }
  const sourceArchive = path.join(runtimeRoot, 'source.zip');
  const sourceHash = '57eb069465ad52bc328bec597c820163afc94d85469e9299f2b8b210c71897b4';
  if (createHash('sha256').update(fs.readFileSync(sourceArchive)).digest('hex') !== sourceHash) throw new Error('EasyTier corresponding source archive mismatch');
  for (const entry of entries) {
    const output = path.join(root, entry.destination);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    if (!fs.existsSync(output) || createHash('sha256').update(fs.readFileSync(output)).digest('hex') !== entry.sha256) {
      fs.copyFileSync(path.join(runtimeRoot, entry.source), output);
    }
  }
  if (platform === 'Windows' || platform === 'All') {
    fs.copyFileSync(path.join(root, 'third_party/easytier/LICENSE-EasyTier-LGPL-3.0.txt'), path.join(root, 'vendor/easytier/windows/LICENSE-EasyTier-LGPL-3.0.txt'));
  }
  // Ship corresponding upstream source, the disclosed patch and build recipe.
  // The CLI remains replaceable; neither platform dynamically links it.
  for (const selected of platform === 'All' ? ['Windows', 'Android'] : [platform]) {
    const notices = path.join(root, selected === 'Windows' ? 'vendor/easytier/windows/source' : 'client/generated/easytier/assets/easytier');
    fs.mkdirSync(notices, { recursive: true });
    fs.cpSync(path.join(root, 'third_party/easytier'), notices, { recursive: true });
    fs.copyFileSync(sourceArchive, path.join(notices, 'source.zip'));
  }
  for (const selected of platform === 'All' ? ['Windows', 'Android'] : [platform]) verifyEasyTierFiles(selected, root);
  console.log(`EasyTier ${manifest.version}: verified and staged ${entries.length} files (${platform}).`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some((arg, i) => i % 2 === 0 && !['--platform', '--runtime-root'].includes(arg)) || args.length % 2) throw new Error('Usage: node scripts/prepare-easytier.mjs [--platform Windows|Android|All] [--runtime-root PATH]');
  const options = Object.fromEntries(Array.from({ length: args.length / 2 }, (_, i) => [args[i * 2], args[i * 2 + 1]]));
  prepareEasyTier(options['--platform'] || 'All', options['--runtime-root']);
}
