const {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} = require("node:fs");
const { createHash } = require("node:crypto");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

function assertDataIntegrity(dataDir) {
  for (const name of PROTECTED_NAMES) {
    if (!name.endsWith('.db') || !existsSync(path.join(dataDir, name))) continue;
    let db;
    try {
      db = new DatabaseSync(path.join(dataDir, name), { readOnly: true });
      const rows = db.prepare('PRAGMA quick_check(1)').all();
      if (rows.length !== 1 || Object.values(rows[0])[0] !== 'ok') throw new Error('SQLite integrity check failed');
    } catch (cause) {
      throw new Error(`数据库完整性检查失败：${name}。已停止启动，请保留原文件和WAL日志，在副本上恢复。`, { cause });
    } finally { db?.close(); }
  }
}

const PROTECTED_NAMES = new Set([
  "conversations.db",
  "conversations.db-wal",
  "conversations.db-shm",
  "mem0-history.db",
  "mem0-history.db-wal",
  "mem0-history.db-shm",
  "mem0-vectors.db",
  "mem0-vectors.db-wal",
  "mem0-vectors.db-shm",
  "mem0-vectors_entities.db",
  "mem0-vectors_entities.db-wal",
  "mem0-vectors_entities.db-shm",
  "persona.md",
]);

function sha256(filePath) {
  return createHash("sha256").update(require("node:fs").readFileSync(filePath)).digest("hex");
}

function createVersionedDataBackup(dataDir, backupRoot, version) {
  if (!existsSync(dataDir)) return { created: false, files: [] };
  const safeVersion = String(version || "unknown").replace(/[^0-9A-Za-z._-]/g, "-");
  const destination = path.join(backupRoot, `before-${safeVersion}`);
  const manifestPath = path.join(destination, "manifest.json");
  if (existsSync(manifestPath)) return { created: false, files: [] };

  const files = readdirSync(dataDir)
    .filter((name) => PROTECTED_NAMES.has(name))
    .filter((name) => statSync(path.join(dataDir, name)).isFile());
  if (!files.length) return { created: false, files: [] };

  mkdirSync(destination, { recursive: true });
  const manifest = [];
  for (const name of files) {
    const source = path.join(dataDir, name);
    const target = path.join(destination, name);
    copyFileSync(source, target);
    manifest.push({ name, size: statSync(target).size, sha256: sha256(target) });
  }
  assertDataIntegrity(destination);
  for (const item of manifest) {
    const target = path.join(destination, item.name);
    item.size = statSync(target).size;
    item.sha256 = sha256(target);
  }
  writeFileSync(manifestPath, JSON.stringify({ version, integrity: 'ok', createdAt: new Date().toISOString(), files: manifest }, null, 2), "utf8");
  return { created: true, destination, files: manifest };
}

module.exports = { createVersionedDataBackup, assertDataIntegrity };
