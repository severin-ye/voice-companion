const { readFileSync, renameSync, rmSync, writeFileSync } = require("node:fs");

function readRuntimeRecord(runtimePath) {
  try {
    const value = JSON.parse(readFileSync(runtimePath, "utf8"));
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeRuntimeRecord(runtimePath, record) {
  const temporary = `${runtimePath}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(record), "utf8");
  renameSync(temporary, runtimePath);
}

function removeOwnedRuntimeRecord(runtimePath, instanceToken) {
  const current = readRuntimeRecord(runtimePath);
  if (current?.instanceToken !== instanceToken) return false;
  rmSync(runtimePath, { force: true });
  return true;
}

function isRuntimeRecordFresh(record, now = Date.now(), maxAgeMs = 10_000) {
  const heartbeat = Date.parse(String(record?.heartbeatAt || ""));
  return Number.isFinite(heartbeat) && now - heartbeat >= 0 && now - heartbeat <= maxAgeMs;
}

module.exports = {
  isRuntimeRecordFresh,
  readRuntimeRecord,
  removeOwnedRuntimeRecord,
  writeRuntimeRecord,
};
