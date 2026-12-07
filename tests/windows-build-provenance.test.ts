import { test, type TestContext } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beginBuild, completeBuild, verifyBuild } from '../scripts/windows-build-provenance.mjs';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sumoer-provenance-fixture-'));
  t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (name: string, value: string) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
  put('package.json', JSON.stringify({version:'1.2.3'}));
  put('client/lib/main.dart', 'anonymous fixture');
  put('client/pubspec.yaml', 'version: 1.2.3+1');
  put('client/pubspec.lock', 'fixture dependency');
  put('client/build/windows/x64/runner/Release/sumoer.exe', 'fixture exe');
  put('client/build/windows/x64/runner/Release/data/app.so', 'fixture aot');
  put('client/build/windows/x64/runner/Release/flutter_windows.dll', 'fixture engine');
  return { root, put };
}
const sdk = { frameworkVersion:'fixture', frameworkRevision:'123', engineRevision:'456', dartSdkVersion:'fixture', channel:'stable' };
test('old Release without provenance is rejected without creating a candidate', t => {
  const {root} = fixture(t);
  assert.throws(() => verifyBuild(root), /rebuild/i);
  assert.equal(fs.existsSync(path.join(root, 'release')), false);
});
test('a completed fixture build verifies; source and dependency edits invalidate it', t => {
  const {root,put} = fixture(t);
  beginBuild(root, sdk); completeBuild(root); assert.ok(verifyBuild(root));
  put('client/lib/main.dart', 'changed');
  assert.throws(() => verifyBuild(root), /input.*rebuild/i);
  beginBuild(root, sdk); completeBuild(root);
  put('client/pubspec.lock', 'new dependency');
  assert.throws(() => verifyBuild(root), /input.*rebuild/i);
});
test('payload edits, missing payload and interrupted builds reject packaging', t => {
  const {root,put} = fixture(t);
  beginBuild(root, sdk); completeBuild(root);
  put('client/build/windows/x64/runner/Release/data/app.so', 'tampered');
  assert.throws(() => verifyBuild(root), /payload.*rebuild/i);
  beginBuild(root, sdk);
  assert.throws(() => verifyBuild(root), /rebuild/i);
  fs.unlinkSync(path.join(root,'client/build/windows/x64/runner/Release/sumoer.exe'));
  assert.throws(() => completeBuild(root), /payload.*rebuild/i);
});
test('receipt contains only relative hashes and allowlisted SDK metadata; tests and runtime do not affect input', t => {
  const {root,put} = fixture(t);
  put('client/test/private_probe.dart', 'private text');
  put('client/.runtime/private.json', 'private secret');
  beginBuild(root, {...sdk, flutterRoot:root, secret:'private secret'}); completeBuild(root);
  put('client/test/private_probe.dart', 'different private text');
  put('client/.runtime/private.json', 'different secret');
  const receipt = verifyBuild(root);
  const json = JSON.stringify(receipt);
  assert.equal(json.includes(root), false);
  assert.equal(json.includes('private'), false);
  assert.equal(json.includes('anonymous fixture'), false);
});
test('source changes during a build cannot be attested', t => {
  const {root,put} = fixture(t);
  beginBuild(root,sdk); put('client/lib/main.dart','concurrent change');
  assert.throws(() => completeBuild(root), /input.*rebuild/i);
});
test('native configuration, packaging script and backend payload are protected', t => {
  const {root,put} = fixture(t);
  for (const name of ['client/windows/runner/CMakeLists.txt','scripts/build-flutter.ps1','client/test/support/memory_render_scenario.dart']) {
    beginBuild(root,sdk); completeBuild(root); put(name,'changed fixture');
    assert.throws(() => verifyBuild(root), /input.*rebuild/i);
  }
  beginBuild(root,sdk); completeBuild(root); put('dist-server/server/index.js','changed backend');
  assert.throws(() => verifyBuild(root), /payload.*rebuild/i);
});
test('mode-specific generated registrants cannot invalidate the authored build inputs', t => {
  const {root,put} = fixture(t);
  beginBuild(root,sdk);
  put('client/windows/flutter/generated_plugins.cmake','test registration replaced by release');
  completeBuild(root);
  assert.ok(verifyBuild(root));
});
test('legacy or different existing candidates cannot be overwritten by resume', t => {
  const {root,put} = fixture(t);
  beginBuild(root,sdk); const receipt=completeBuild(root);
  const candidate=path.join(root,'release/flutter-1.2.3');
  put('release/flutter-1.2.3/keep.zip','historical artifact');
  assert.throws(() => verifyBuild(root,candidate),/existing candidate.*preserve/i);
  put('release/flutter-1.2.3/windows-build-provenance.json',JSON.stringify(receipt));
  assert.ok(verifyBuild(root,candidate));
  receipt.inputs.sha256='different build';
  put('release/flutter-1.2.3/windows-build-provenance.json',JSON.stringify(receipt));
  assert.throws(() => verifyBuild(root,candidate),/existing candidate.*preserve/i);
  assert.equal(fs.readFileSync(path.join(candidate,'keep.zip'),'utf8'),'historical artifact');
});
