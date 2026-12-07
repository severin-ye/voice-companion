const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const names = new Set(['conversations.db', 'mem0-history.db', 'mem0-vectors.db', 'mem0-vectors_entities.db', 'persona.md']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function regularTree(file, directory = false) {
  const absolute = path.resolve(file);
  const root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw Error('Backup path is a link');
  }
  const info = fs.lstatSync(absolute);
  if (directory ? !info.isDirectory() : !info.isFile()) throw Error('Invalid backup file');
  return info;
}
function hash(file) {
  // Read in bounded blocks so a large backup cannot exhaust desktop memory.
  const digest = createHash('sha256'), block = Buffer.alloc(1024 * 1024);
  const descriptor = fs.openSync(file, 'r');
  try { for (;;) { const size = fs.readSync(descriptor, block); if (!size) break; digest.update(block.subarray(0, size)); } }
  finally { fs.closeSync(descriptor); }
  return digest.digest('hex');
}

/** Creates a separate usable profile; never modifies the current desktop or server. */
function restoreMemoryBackup({ userDataRoot, generation, expectedStoreId, expectedDataIdentity }) {
  if (!path.isAbsolute(userDataRoot) || !path.isAbsolute(generation)) throw Error('Absolute paths required');
  regularTree(userDataRoot, true);
  regularTree(generation, true);
  const backupRoot = path.join(path.resolve(userDataRoot), 'server-memory-backups');
  const relative = path.relative(backupRoot, path.resolve(generation));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Backup is outside this desktop');
  const manifestFile = path.join(generation, 'manifest.json');
  if (regularTree(manifestFile).size > 1024 * 1024) throw Error('Oversized manifest');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (manifest.schemaVersion !== 1 || !uuid.test(manifest.storeId) || !uuid.test(manifest.snapshotId)
      || !/^[0-9a-f]{16}$/i.test(manifest.dataIdentity)
      || manifest.storeId !== expectedStoreId || manifest.dataIdentity !== expectedDataIdentity
      || !Array.isArray(manifest.files) || !manifest.files.length) throw Error('Backup identity mismatch');
  const seen = new Set(); let total = 0;
  for (const file of manifest.files) {
    if (!names.has(file.name) || seen.has(file.name) || !Number.isSafeInteger(file.size) || file.size <= 0
        || !/^[0-9a-f]{64}$/.test(file.sha256)) throw Error('Invalid manifest entry');
    seen.add(file.name); total += file.size;
    if (total > 1024 ** 3) throw Error('Backup too large');
    if (regularTree(path.join(generation, file.name)).size !== file.size) throw Error('Backup is incomplete');
  }
  if (!seen.has('conversations.db') || !seen.has('persona.md')) throw Error('Missing core memory files');
  const mem0 = ['mem0-history.db', 'mem0-vectors.db', 'mem0-vectors_entities.db'];
  if (mem0.some(name => seen.has(name)) && !mem0.every(name => seen.has(name))) throw Error('Incomplete memory index');
  const parent = path.join(userDataRoot, 'recovered-stores');
  fs.mkdirSync(parent, { recursive: true }); regularTree(parent, true);
  const storeId = randomUUID(), profile = path.join(parent, storeId), staging = `${profile}.partial`;
  fs.mkdirSync(staging); const data = path.join(staging, 'data'); fs.mkdirSync(data);
  try {
    for (const file of manifest.files) {
      const target = path.join(data, file.name);
      fs.copyFileSync(path.join(generation, file.name), target, fs.constants.COPYFILE_EXCL);
      if (hash(target) !== file.sha256) throw Error('Backup checksum mismatch');
      if (file.name.endsWith('.db')) {
        const db = new DatabaseSync(target, { readOnly: true });
        try { if (Object.values(db.prepare('PRAGMA quick_check').get())[0] !== 'ok') throw Error('Invalid SQLite backup'); }
        finally { db.close(); }
      }
    }
    // A never-configured empty memory engine still needs the expected SQLite files.
    if (!seen.has(mem0[0])) for (const name of mem0) { const db = new DatabaseSync(path.join(data, name)); db.exec('PRAGMA user_version=0'); db.close(); }
    const config = path.join(userDataRoot, '.env.local');
    if (fs.existsSync(config)) {
      regularTree(config);
      fs.copyFileSync(config, path.join(staging, '.env.local'), fs.constants.COPYFILE_EXCL);
    } else fs.writeFileSync(path.join(staging, '.env.local'), '# Restored memory; configure model services to chat.\n', { flag: 'wx', mode: 0o600 });
    // Vector interpretation belongs to the backup, credentials belong to this PC.
    if (manifest.embedding) {
      const { model, dimensions } = manifest.embedding;
      if (typeof model !== 'string' || /[\r\n\0]/.test(model) || model.length > 256 || !Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 65536) throw Error('Invalid embedding configuration');
      const envFile = path.join(staging, '.env.local');
      const previous = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).filter(line => !/^\s*(?:export\s+)?ARK_EMBEDDING_(?:MODEL|DIMS)\s*=/.test(line));
      fs.writeFileSync(envFile, `${previous.join('\n')}\nARK_EMBEDDING_MODEL=${JSON.stringify(model)}\nARK_EMBEDDING_DIMS=${dimensions}\n`, { mode: 0o600 });
    }
    const dataIdentity = createHash('sha256').update(path.join(profile, 'data').replaceAll('\\', '/').toLowerCase()).digest('hex').slice(0, 16);
    fs.writeFileSync(path.join(data, '.store-identity.json'), JSON.stringify({ schemaVersion: 1, storeId, dataIdentity }), { flag: 'wx' });
    fs.writeFileSync(path.join(staging, 'restored-from.json'), JSON.stringify({ schemaVersion: 1, sourceStoreId: manifest.storeId, sourceDataIdentity: manifest.dataIdentity, snapshotId: manifest.snapshotId, restoredAt: new Date().toISOString() }), { flag: 'wx' });
    fs.renameSync(staging, profile);
    return { userDataRoot: profile, storeId, dataIdentity, snapshotId: manifest.snapshotId };
  } catch (error) { fs.rmSync(staging, { recursive: true, force: true }); throw error; }
}
module.exports = { restoreMemoryBackup, regularTree, hash };
