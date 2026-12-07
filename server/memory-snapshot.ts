import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { backup, DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { createGzip } from 'node:zlib';
import type { ConversationStore } from './store.js';

export interface MemorySnapshotManifest {
  schemaVersion: 1;
  storeId: string;
  dataIdentity: string;
  revision: string;
  appVersion: string;
  createdAt: string;
  snapshotId: string;
  embedding: { model: string; dimensions: number };
  files: Array<{ name: string; size: number; sha256: string }>;
  /** Absent backend files are explicit; a partial backend is always rejected. */
  absentOptionalFiles?: string[];
}
export interface MemorySnapshotOptions {
  store: ConversationStore;
  dataDir: string;
  personaPath: string;
  storeId: string;
  dataIdentity: string;
  appVersion: string;
  env: NodeJS.ProcessEnv;
  withSnapshotBarrier: <T>(action: () => Promise<T>) => Promise<T>;
  memoryAvailable?: boolean;
  tempRoot?: string;
  backup?: typeof backupSqliteDatabase;
}
export class MemorySnapshotBusyError extends Error { readonly status = 503; }
export async function backupSqliteDatabase(source: string, destination: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const db = new DatabaseSync(source, { readOnly: true });
  const deadline = Date.now() + 30_000;
  try {
    await backup(db, destination, { rate: 64, progress: () => {
      signal?.throwIfAborted();
      if (Date.now() > deadline) throw new MemorySnapshotBusyError('snapshot busy: online backup deadline');
    } });
    signal?.throwIfAborted();
  } finally { db.close(); }
}

// Sanitization and VACUUM run outside the voice event loop. VACUUM is essential:
// deleting keys alone can leave credentials in SQLite free pages in the export.
async function sanitizeConversations(path: string, databases: string[], signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData.path);
    try {
      db.exec("PRAGMA secure_delete=ON; DELETE FROM app_state WHERE NOT (key GLOB 'mem0.*' OR key GLOB 'memory.*' OR key IN ('sumoer.memory-ledger.v2','sumoer.memory-consolidation.v1','sumoer.standing-context.v1','sumoer.owner-prompt.v1','sumoer.prompt-settings.v1')); VACUUM; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;");
    } finally { db.close(); }
    for (const file of workerData.databases) {
      const checked = new DatabaseSync(file, {readOnly:true});
      try {
        const rows = checked.prepare('PRAGMA quick_check').all();
        if(rows.length !== 1 || Object.values(rows[0])[0] !== 'ok') throw Error('Snapshot database integrity failed');
      } finally { checked.close(); }
    }
    parentPort.postMessage('done');
  `, { eval: true, workerData: {path, databases} });
  await new Promise<void>((done, reject) => {
    const abort = () => { void worker.terminate(); };
    let workerError: Error | undefined;
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('error', error => { workerError = error; });
    worker.once('exit', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (workerError) reject(workerError);
      else if (code !== 0) reject(new Error('snapshot sanitization failed'));
      else done();
    });
    if (signal?.aborted) abort();
  });
}
async function digest(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}
async function present(path: string): Promise<boolean> {
  try { await access(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export class MemorySnapshotService {
  private busy = false;
  constructor(private readonly options: MemorySnapshotOptions) {}
  async revision() {
    const { store, personaPath, storeId, dataIdentity, appVersion } = this.options;
    return { schemaVersion: 1 as const, storeId, dataIdentity,
      revision: `${store.memoryBackupRevision()}:${await digest(personaPath)}`, appVersion };
  }
  private inBarrier<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    // A queued network-backed memory write can take arbitrarily long. Abandon a
    // cancelled/timed-out waiter before it starts; the eventual queued callback
    // checks the cancellation and cannot recreate disposed temporary files.
    return new Promise<T>((resolve, reject) => {
      let started = false;
      let abandoned = false;
      const timeout = setTimeout(() => {
        if (!started) {
          abandoned = true;
          signal?.removeEventListener('abort', abort);
          reject(new MemorySnapshotBusyError('snapshot busy: memory queue deadline'));
        }
      }, 30_000);
      timeout.unref();
      const abort = () => {
        if (!started) {
          abandoned = true;
          clearTimeout(timeout);
          signal?.removeEventListener('abort', abort);
          reject(signal?.reason || new Error('snapshot aborted'));
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.options.withSnapshotBarrier(async () => {
        started = true;
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        signal?.throwIfAborted();
        if (abandoned) throw new MemorySnapshotBusyError('snapshot waiter abandoned');
        return action();
      }).then(resolve, reject);
      if (signal?.aborted) abort();
    });
  }
  async create(signal?: AbortSignal): Promise<{ manifest: MemorySnapshotManifest; directory: string; path: string; dispose: () => Promise<void> }> {
    if (this.busy) throw new MemorySnapshotBusyError('snapshot busy');
    this.busy = true;
    let directory: string | undefined;
    let disposed = false;
    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      try { if (directory) await rm(directory, { recursive: true, force: true }); }
      finally { this.busy = false; }
    };
    try {
      signal?.throwIfAborted();
      directory = await mkdtemp(join(this.options.tempRoot || tmpdir(), 'sumoer-memory-snapshot-'));
      const snapshotDirectory = directory;
      const manifest = await this.inBarrier(async () => {
        const { store, dataDir, env, personaPath } = this.options;
        const vectors = resolve(env.SUMOER_MEM0_VECTORS || join(dataDir, 'mem0-vectors.db'));
        const entities = vectors.replace(/\.db$/, '_entities.db');
        if (vectors === entities) throw new Error('vector path must end in .db for independent entities storage');
        const sources = [
          { name: 'conversations.db', source: store.memoryBackupPath() },
          { name: 'mem0-vectors.db', source: vectors },
          { name: 'mem0-vectors_entities.db', source: entities },
          { name: 'mem0-history.db', source: resolve(env.SUMOER_MEM0_HISTORY || join(dataDir, 'mem0-history.db')) },
        ];
        if (new Set(sources.map(file => resolve(file.source))).size !== sources.length) throw new Error('snapshot database paths must be distinct');
        const available = await Promise.all(sources.slice(1).map(file => present(file.source)));
        const emptyBackend = available.every(value => !value);
        if (!available.every(Boolean)) {
          let hasLedger = true;
          try {
            const ledger = JSON.parse(store.getState('sumoer.memory-ledger.v2') || '{}');
            hasLedger = Object.keys(ledger.records || {}).length > 0 || Object.keys(ledger.versions || {}).length > 0 || (ledger.migratedIds || []).length > 0;
          } catch { /* malformed ledger is not proof of no memory */ }
          const memoryState = store.hasMemoryBackupState();
          if (!emptyBackend || this.options.memoryAvailable || hasLedger || memoryState) throw new Error('memory backend incomplete: required database 缺失');
        }
        const selected = emptyBackend ? sources.slice(0, 1) : sources;
        for (let attempt = 0; attempt < 3; attempt++) {
          signal?.throwIfAborted();
          const before = await this.revision();
          const persona = await readFile(personaPath);
          if (createHash('sha256').update(persona).digest('hex') !== before.revision.split(':')[1]) continue;
          for (const file of selected) await (this.options.backup || backupSqliteDatabase)(file.source, join(snapshotDirectory, file.name), signal);
          const after = await this.revision();
          if (before.revision !== after.revision) continue;
          await writeFile(join(snapshotDirectory, 'persona.md'), persona);
          return { ...before, createdAt: new Date().toISOString(), snapshotId: randomUUID(),
            embedding: { model: env.ARK_EMBEDDING_MODEL || '', dimensions: Number(env.ARK_EMBEDDING_DIMS || 2048) },
            files: [...selected.map(file => ({name:file.name,size:0,sha256:''})), {name:'persona.md',size:0,sha256:''}],
            ...(emptyBackend ? { absentOptionalFiles:sources.slice(1).map(file=>file.name) } : {}) } satisfies MemorySnapshotManifest;
        }
        throw new MemorySnapshotBusyError('snapshot changed during backup; 请重试数据变化');
      }, signal);
      await sanitizeConversations(join(directory, 'conversations.db'), manifest.files.filter(file=>file.name.endsWith('.db')).map(file=>join(snapshotDirectory,file.name)), signal);
      for (const file of manifest.files) {
        const path = join(directory,file.name);
        file.size = (await stat(path)).size;
        file.sha256 = await digest(path,signal);
      }
      const json = Buffer.from(JSON.stringify(manifest));
      if (json.length > 1024 * 1024) throw new Error('snapshot manifest too large');
      const header = Buffer.alloc(4); header.writeUInt32BE(json.length);
      async function* bytes() {
        yield header; yield json;
        for (const file of manifest.files) yield* createReadStream(join(snapshotDirectory,file.name), {signal});
      }
      const path = join(directory,'snapshot.gz');
      await pipeline(Readable.from(bytes()),createGzip(),createWriteStream(path),{signal});
      signal?.throwIfAborted();
      return { manifest, directory, path, dispose };
    } catch(error) { await dispose(); throw error; }
  }
}
