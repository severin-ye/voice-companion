const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// null means gone; undefined means alive but identity unavailable (fail closed).
function processStart(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return undefined;
  try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH' ? null : undefined; }
  if (pid === process.pid) return Math.round(Date.now() - process.uptime() * 1000);
  if (process.platform !== 'win32') return undefined;
  try {
    const value = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', windowsHide: true, timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
    const started = Date.parse(value.trim());
    return Number.isFinite(started) ? started : undefined;
  } catch { return undefined; }
}
function ownerIsLive(owner, inspect = processStart) {
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid < 1) return true;
  const actual = inspect(owner.pid);
  if (actual === null) return false;
  if (actual === undefined) return true;
  if (Number.isFinite(owner.processStartedAt)) return Math.abs(actual - owner.processStartedAt) < 1000;
  const recorded = Date.parse(owner.startedAt || '');
  return !Number.isFinite(recorded) || actual <= recorded + 1000;
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } }
function busy() { return Object.assign(Error('本机数据正在由另一服务使用'), { code: 'WRITER_BUSY' }); }
function publishClaim(prepared, claim) {
  // Windows can briefly deny an otherwise valid directory rename. Retry only
  // while no claim exists; an arriving contender must go through owner checks.
  const deadline = performance.now() + 150;
  const delays = [10, 20, 40, 80];
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(prepared, claim); return; } catch (error) {
      const remaining = deadline - performance.now();
      if (fs.existsSync(claim) || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) ||
          attempt >= delays.length || remaining <= 0) throw error;
      Atomics.wait(sleeper, 0, 0, Math.min(delays[attempt], remaining));
      if (fs.existsSync(claim)) throw error;
    }
  }
}
function acquireWriterLease({ userData, pid = process.pid, instanceToken, processStartedAt = processStart(process.pid), processStart: inspect = processStart }) {
  const lock = path.join(userData, 'flutter-backend.lock');
  const claim = `${lock}.claim`;
  const ownerName = `${pid}-${instanceToken}.json`;
  const owner = { pid, instanceToken, processStartedAt };
  // Publish a complete owner directory atomically. There is no visible
  // mkdir-to-owner-write gap that a crash could leave permanently locked.
  const prepared = `${claim}.${ownerName}.prepared`;
  fs.mkdirSync(prepared);
  fs.writeFileSync(path.join(prepared, ownerName), JSON.stringify(owner), {flag:'wx'});
  try {
   try { publishClaim(prepared, claim); } catch (error) {
    if (!fs.existsSync(claim)) throw error;
    const entries = fs.readdirSync(claim);
    if (entries.length > 1) throw busy();
    if (entries.length === 1) {
      const oldPath = path.join(claim, entries[0]);
      if (ownerIsLive(readJson(oldPath), inspect)) throw busy();
      // The unique old filename prevents a losing contender deleting a new
      // owner's marker. Never recursively remove this shared directory.
      try { fs.unlinkSync(oldPath); } catch { throw busy(); }
    }
    // New owners are always nonempty when published. rmdir can only remove a
    // legacy empty claim or a dead owner's now-empty directory.
    try { fs.rmdirSync(claim); } catch { throw busy(); }
    try { publishClaim(prepared, claim); } catch (error) {
      if (fs.existsSync(claim)) throw busy();
      throw error;
    }
   }
  } finally {
    try { fs.unlinkSync(path.join(prepared, ownerName)); fs.rmdirSync(prepared); } catch {}
  }
  const marker = path.join(claim, ownerName);
  try {
    const runtimePath = path.join(userData, 'runtime.json');
    const oldLock = readJson(lock), runtime = readJson(runtimePath);
    if ((fs.existsSync(lock) && (!oldLock || ownerIsLive(oldLock, inspect))) ||
        (fs.existsSync(runtimePath) && (!runtime || ownerIsLive(runtime, inspect)))) throw busy();
    fs.rmSync(lock, { force: true });
    fs.writeFileSync(lock, JSON.stringify(owner), { flag: 'wx' });
  } catch (error) { try { fs.unlinkSync(marker); fs.rmdirSync(claim); } catch {} throw error; }
  return { release() {
    if (readJson(lock)?.instanceToken === instanceToken) fs.rmSync(lock, { force: true });
    try { fs.unlinkSync(marker); fs.rmdirSync(claim); } catch {}
  } };
}
module.exports = { acquireWriterLease, ownerIsLive, processStart };
