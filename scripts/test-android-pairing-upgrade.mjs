import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { X509Certificate } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import selfsigned from 'selfsigned';

// Explicit emulator serial is required: never seed pairing state on a real phone.
const [serial, priorApk, candidateApk, testApk, receiptPath, priorVersion = '11.0.2'] = process.argv.slice(2);
if (!/^emulator-\d+$/.test(serial ?? '') || !/^\d+\.\d+\.\d+$/.test(priorVersion) || !receiptPath ||
    [priorApk, candidateApk, testApk].some(p => !p || !fs.statSync(p).isFile())) {
  throw new Error('Usage: node scripts/test-android-pairing-upgrade.mjs emulator-N prior.apk candidate.apk test.apk receipt.json [priorVersion]');
}
const adb = path.join(process.env.ANDROID_HOME ?? path.join(process.env.USERPROFILE, '.codex/sumoer-dev/android-sdk'), 'platform-tools/adb.exe');
const run = promisify(execFile);
const command = async (...args) => (await run(adb, ['-s', serial, ...args], { timeout: 180000, maxBuffer: 1024 * 1024 })).stdout;
const generated = await selfsigned.generate([{ name: 'commonName', value: 'controlled-pairing-upgrade' }], { days: 1, keySize: 2048 });
const pin = new X509Certificate(generated.cert).fingerprint256.replaceAll(':', '').toLowerCase();
let requests = 0, enrollments = 0, enrolledId;
const server = https.createServer({ key: generated.private, cert: generated.cert }, (req, res) => {
  requests++;
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    let result = {};
    if (req.url === '/api/device/enroll') {
      const parsed = JSON.parse(body); enrollments++; enrolledId = parsed.id;
      if (parsed.key !== 'c'.repeat(43) || parsed.id !== '12345678-1234-1234-1234-123456789abc') {
        res.writeHead(403); res.end('{}'); return;
      }
      result = { deviceId: parsed.id, selected: true };
    } else if (req.url.startsWith('/api/device/link')) {
      result = { selected: true, generation: 1 };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(result));
  });
});
// Reserve an ephemeral port, then close it to make the first restore truly offline.
await new Promise(resolve => server.listen(0, '0.0.0.0', resolve));
const port = server.address().port;
await new Promise(resolve => server.close(resolve));
const component = 'com.severin.sumoer.test/com.severin.sumoer.testing.PairingUpgradeInstrumentation';
const receipt = { serial, prior: path.basename(priorApk), candidate: path.basename(candidateApk), cases: {}, noUiClicks: true, noAudio: true };
try {
  await command('install', '-r', '-d', priorApk);
  await command('install', '-r', testApk);
  const seed = await command('shell', 'am', 'instrument', '-w', '-e', 'step', 'seed', '-e', 'priorVersion', priorVersion, '-e', 'pin', pin, '-e', 'port', String(port), component);
  if (!seed.includes('result=PASS')) throw new Error(`Prior-release encrypted seed failed: ${seed}`);
  receipt.cases.priorReleaseEncryptedSeed = true;
  await command('shell', 'am', 'force-stop', 'com.severin.sumoer');
  await command('install', '-r', candidateApk);
  await command('shell', 'pm', 'grant', 'com.severin.sumoer', 'android.permission.BLUETOOTH_CONNECT');
  await command('shell', 'pm', 'grant', 'com.severin.sumoer', 'android.permission.POST_NOTIFICATIONS');
  const child = spawn(adb, ['-s', serial, 'shell', 'am', 'instrument', '-w', '-e', 'step', 'recover', '-e', 'priorVersion', priorVersion, '-e', 'port', String(port), component], { windowsHide: true });
  let output = '', started = false;
  const timeout = setTimeout(() => child.kill(), 150000);
  child.stdout.on('data', chunk => {
    output += chunk;
    if (!started && output.includes('offline-pair-retained')) {
      started = true;
      setTimeout(() => { server.listen(port, '0.0.0.0'); }, 3500);
    }
  });
  child.stderr.on('data', chunk => { output += chunk; });
  await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
  clearTimeout(timeout);
  if (!output.includes('result=PASS') || !started || enrollments < 1) throw new Error(`Overlay/cold-start recovery failed: ${output}`);
  receipt.cases = { ...receipt.cases, signedOverlay: true, offlinePairRetained: true, pcReturnReconnected: true, identityAndKeyUnchanged: true, staleFrontendDidNotReplaceNativeEndpoints: true, silenceStoppedAndRetainedPair: true };
  const before = requests;
  await new Promise(resolve => setTimeout(resolve, 4000));
  receipt.cases.noRequestsAfterSilence = requests === before;
  if (!receipt.cases.noRequestsAfterSilence) throw new Error('Requests continued after silence');
  receipt.enrollments = enrollments;
  receipt.expectedDeviceIdentity = enrolledId === '12345678-1234-1234-1234-123456789abc';
  console.log(JSON.stringify(receipt));
} finally {
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await command('shell', 'am', 'force-stop', 'com.severin.sumoer');
  await command('uninstall', 'com.severin.sumoer.test').catch(() => {});
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
}
