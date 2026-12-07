// Local build evidence, outside the shipped app and all application data roots.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const receiptPath = 'client/build/windows/sumoer-build-provenance.json';
const pendingPath = 'client/build/windows/sumoer-build-provenance.pending.json';
const payloadPath = 'client/build/windows/x64/runner/Release';
const buildArguments = ['build', 'windows', '--release'];
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = reason => { throw new Error(`${reason}. Rebuild with scripts/build-flutter.ps1 -Platform Windows (optionally -BuildOnly), then retry -PackageOnly.`); };
function filesUnder(root, relative, output) {
  const full = path.join(root, relative);
  if (!fs.existsSync(full)) return;
  const stat = fs.lstatSync(full);
  if (stat.isSymbolicLink()) fail('Symlink in build inputs or payload');
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(full).sort()) {
      if (['.git', '.runtime', '.dart_tool', 'build', 'ephemeral', 'node_modules', 'test', 'tests', 'integration_test', 'test_driver'].includes(name)) continue;
      filesUnder(root, `${relative}/${name}`, output);
    }
  } else if (stat.isFile()) output[relative] = hash(fs.readFileSync(full));
}
function snapshot(root, paths) {
  const files = {};
  for (const relative of paths) filesUnder(root, relative, files);
  const ordered = Object.fromEntries(Object.entries(files).sort(([a],[b]) => a.localeCompare(b, 'en')));
  return { sha256:hash(JSON.stringify(ordered)), files:ordered };
}
function inputs(root) {
  // Deliberate allowlist: no tests, personal data, generated SDK path manifests,
  // Android signing configuration, environment files, or absolute paths.
  return snapshot(root, ['package.json','package-lock.json','tsconfig.server.json',
    'scripts/sumoer-agent.cjs','scripts/write-flutter-agent-launcher.mjs',
    'client/pubspec.yaml','client/pubspec.lock','client/lib','client/assets',
    'client/windows/runner','client/windows/CMakeLists.txt','client/windows/flutter/CMakeLists.txt',
    // Flutter regenerates plugin registrants for profile/test vs release. They
    // are build outputs, protected by the resulting native payload hashes.
    'client/integration_test/memory_render_windows_test.dart',
    'client/test/support/memory_render_scenario.dart','client/test_driver/integration_driver.dart',
    'server','shared','desktop','config',
    'scripts/build-flutter.ps1','scripts/windows-build-provenance.mjs',
    'scripts/analyze-flutter.mjs','scripts/sync-flutter-version.mjs','scripts/prepare-easytier.mjs',
    'scripts/stage-flutter-backend.mjs','scripts/flutter-backend.cjs','scripts/flutter-installer.nsi',
    'scripts/read-memory-backup.cjs','scripts/restore-memory-backup.cjs','scripts/write-flutter-uninstall-manifest.mjs']);
}
function payload(root) {
  for (const name of ['sumoer.exe','flutter_windows.dll','data/app.so']) {
    if (!fs.existsSync(path.join(root,payloadPath,name))) fail('Windows payload is incomplete');
  }
  return snapshot(root,[payloadPath,'dist-server','vendor/easytier/windows']);
}
function gitIdentity(root) {
  try {
    const commit = execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
    const dirty = execFileSync('git',['status','--porcelain','--untracked-files=normal'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim().length > 0;
    return {commit,dirty};
  } catch { return {commit:null,dirty:null}; }
}
function read(root, relative) {
  try { return JSON.parse(fs.readFileSync(path.join(root,relative),'utf8')); }
  catch { fail('Missing or unreadable Windows build provenance'); }
}
function write(root,relative,value) {
  fs.mkdirSync(path.dirname(path.join(root,relative)),{recursive:true});
  fs.writeFileSync(path.join(root,relative),JSON.stringify(value,null,2)+'\n');
}
export function beginBuild(root, sdk) {
  const flutter = Object.fromEntries(['frameworkVersion','frameworkRevision','engineRevision','dartSdkVersion','channel'].map(key => [key,sdk[key]]));
  if (Object.values(flutter).some(value => typeof value !== 'string' || !value)) fail('Missing Flutter SDK identity');
  fs.rmSync(path.join(root,receiptPath),{force:true});
  const pending = {schema:1,version:JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).version,
    inputs:inputs(root),git:gitIdentity(root),flutter,buildArguments,startedAt:new Date().toISOString()};
  write(root,pendingPath,pending);
  return pending;
}
export function completeBuild(root) {
  const pending = read(root,pendingPath);
  if (pending.schema !== 1 || pending.inputs?.sha256 !== inputs(root).sha256) fail('Build input changed while Flutter was running');
  const receipt = {...pending,payload:payload(root),completedAt:new Date().toISOString()};
  write(root,receiptPath,receipt);
  fs.rmSync(path.join(root,pendingPath));
  return receipt;
}
export function verifyBuild(root, candidate) {
  if (fs.existsSync(path.join(root,pendingPath))) fail('Windows build did not finish');
  const receipt = read(root,receiptPath);
  if (receipt.schema !== 1 || !receipt.completedAt || !receipt.flutter?.frameworkRevision ||
      JSON.stringify(receipt.buildArguments) !== JSON.stringify(buildArguments)) fail('Invalid Windows build provenance');
  if (receipt.inputs?.sha256 !== inputs(root).sha256) fail('Windows build input does not match current source');
  if (receipt.payload?.sha256 !== payload(root).sha256) fail('Windows payload does not match the completed build');
  if (candidate && fs.existsSync(candidate)) {
    let prior;
    try { prior = JSON.parse(fs.readFileSync(path.join(candidate,'windows-build-provenance.json'),'utf8')); }
    catch { fail('Existing candidate has no Windows provenance; preserve it and use a new release version'); }
    if (prior.version !== receipt.version || prior.inputs?.sha256 !== receipt.inputs.sha256 || prior.payload?.sha256 !== receipt.payload.sha256) {
      fail('Existing candidate belongs to another build; preserve it and use a new release version');
    }
  }
  return receipt;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
  const command = process.argv[2];
  if (command === 'begin') beginBuild(root,JSON.parse(fs.readFileSync(0,'utf8').replace(/^\uFEFF/,'')));
  else if (command === 'complete') completeBuild(root);
  else if (command === 'verify') verifyBuild(root,process.argv[3]);
  else fail('Expected begin, complete or verify');
  console.log(`Windows build provenance: ${command} passed.`);
}
