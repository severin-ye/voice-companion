import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
const require = createRequire(import.meta.url);
const { reconcileDesktopData, DATABASES } = require('../desktop/data-reconciliation.cjs');
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'sumoer-reconcile-synthetic-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const sourceRoot = join(root, 'source'), priorRoot = join(root, 'prior'), targetRoot = join(root, 'staged');
  const handles: Record<string, DatabaseSync> = {};
  for (const [label, location] of [['source', sourceRoot], ['prior', priorRoot]]) {
    mkdirSync(join(location, 'data'), { recursive: true });
    for (const name of DATABASES) {
      const db = new DatabaseSync(join(location, 'data', name));
      handles[label + '/' + name] = db;
      if (name === 'conversations.db') db.exec('CREATE TABLE turns(id INTEGER PRIMARY KEY, content TEXT); CREATE TABLE app_state(key TEXT PRIMARY KEY,value TEXT);');
      else if (name === 'mem0-history.db') db.exec('CREATE TABLE memory_history(id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT,previous_value TEXT,new_value TEXT,action TEXT,created_at TEXT,updated_at TEXT,is_deleted INTEGER); CREATE TABLE messages(id TEXT PRIMARY KEY,content TEXT,role TEXT);');
      else db.exec('CREATE TABLE vectors(id TEXT PRIMARY KEY,vector BLOB NOT NULL,payload TEXT NOT NULL); CREATE TABLE memory_migrations(id INTEGER PRIMARY KEY,user_id TEXT UNIQUE);');
      if (name !== 'conversations.db' && name !== 'mem0-history.db') db.prepare('INSERT INTO memory_migrations VALUES (1,?)').run(label);
    }
  }
  cleanups.push(() => { for (const db of Object.values(handles)) db.close(); });
  writeFileSync(join(sourceRoot, '.env.local'), 'PRIVATE_TEST_KEY=synthetic-secret');
  writeFileSync(join(sourceRoot, 'data', 'persona.md'), 'synthetic-persona');
  mkdirSync(join(sourceRoot, 'data', 'lan-host'));
  for (const file of ['identity.json', 'pairing.json']) writeFileSync(join(sourceRoot, 'data', 'lan-host', file), '{"fixture":"private"}');
  writeFileSync(join(sourceRoot, 'data', 'lan-host', 'ephemeral.json'), 'do-not-copy');
  mkdirSync(join(sourceRoot, '.runtime')); writeFileSync(join(sourceRoot, '.runtime', 'lock'), 'do-not-copy');
  const options = { sourceRoot, priorRoot, targetRoot, dataIdentity: '0123456789abcdef' };
  const db = (label: string, name = 'conversations.db') => handles[label + '/' + name];
  const vector = (label: string, id: string, data: string, extra = {}, entities = false) => db(label, entities ? 'mem0-vectors_entities.db' : 'mem0-vectors.db').prepare('INSERT INTO vectors VALUES (?,?,?)').run(id, Buffer.from([1, 2, 3, 4]), JSON.stringify({ data, user_id: 'u', agent_id: 'a', ...extra }));
  const target = (name: string) => { const database = new DatabaseSync(join(targetRoot, 'data', name), { readOnly: true }); cleanups.push(() => database.close()); return database; };
  return { root, options, db, vector, target };
}
describe('controlled desktop data reconciliation (synthetic only)', () => {
  it.each(['.env.local', 'data/persona.md'])('requires nonempty preferred configuration %s before dryRun or apply', async relative => {
    const t = setup(), file = join(t.options.sourceRoot, relative);
    rmSync(file);
    await expect(reconcileDesktopData({ ...t.options, dryRun: true })).rejects.toThrow('REQUIRED_SOURCE_FILE_MISSING');
    expect(existsSync(t.options.targetRoot)).toBe(false);
    writeFileSync(file, '  \n');
    await expect(reconcileDesktopData(t.options)).rejects.toThrow('REQUIRED_SOURCE_FILE_EMPTY');
    expect(existsSync(t.options.targetRoot)).toBe(false);
  });
  it('backs up uncheckpointed WAL and preserves source bytes, config and durable identity only', async () => {
    const t = setup(), db = t.db('source');
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO turns VALUES(1,\'wal-only\')');
    t.db('prior').exec("INSERT INTO turns VALUES(1,'wal-only')");
    const before = readFileSync(join(t.options.sourceRoot, 'data', 'conversations.db-wal'));
    const result = await reconcileDesktopData(t.options);
    expect(t.target('conversations.db').prepare('SELECT content FROM turns').get()?.content).toBe('wal-only');
    expect(readFileSync(join(t.options.sourceRoot, 'data', 'conversations.db-wal'))).toEqual(before);
    expect(result.sourceUnchanged).toBe(true);
    expect(JSON.stringify(result)).not.toContain('synthetic-secret');
    expect(readFileSync(join(t.options.targetRoot, '.env.local'), 'utf8')).toContain('synthetic-secret');
    expect(existsSync(join(t.options.targetRoot, 'data', 'lan-host', 'identity.json'))).toBe(true);
    expect(existsSync(join(t.options.targetRoot, 'data', 'lan-host', 'pairing.json'))).toBe(true);
    expect(existsSync(join(t.options.targetRoot, 'data', 'lan-host', 'ephemeral.json'))).toBe(false);
    expect(existsSync(join(t.options.targetRoot, '.runtime'))).toBe(false);
    expect(JSON.parse(readFileSync(join(t.options.targetRoot, 'data', '.store-identity.json'), 'utf8')).dataIdentity).toBe(t.options.dataIdentity);
    await expect(reconcileDesktopData(t.options)).rejects.toThrow('TARGET_EXISTS');
  });
  it('rejects an existing target and overlapping/case-insensitive roots before writing', async () => {
    const t = setup(); mkdirSync(t.options.targetRoot);
    writeFileSync(join(t.options.targetRoot, 'sentinel'), 'unchanged');
    await expect(reconcileDesktopData(t.options)).rejects.toThrow('TARGET_EXISTS');
    expect(readFileSync(join(t.options.targetRoot, 'sentinel'), 'utf8')).toBe('unchanged');
    await expect(reconcileDesktopData({ ...t.options, targetRoot: join(t.options.sourceRoot, 'child') })).rejects.toThrow('ROOTS_MUST_BE_DISJOINT');
    await expect(reconcileDesktopData({ ...t.options, sourceRoot: 'relative' })).rejects.toThrow('ABSOLUTE_ROOTS_REQUIRED');
  });
  it('fails closed on same turn ID with different text; dryRun reports without creating any target', async () => {
    const t = setup();
    t.db('source').exec("INSERT INTO turns VALUES(1,'new')"); t.db('prior').exec("INSERT INTO turns VALUES(1,'old')");
    const report = await reconcileDesktopData({ ...t.options, dryRun: true });
    expect(report.conflicts['same-key-different-row']).toBe(1);
    expect(existsSync(t.options.targetRoot)).toBe(false);
    await expect(reconcileDesktopData({ ...t.options, conflictPolicy: 'prefer-source' })).rejects.toThrow('UNRESOLVED_DATA_CONFLICTS');
    expect(existsSync(t.options.targetRoot)).toBe(false);
    expect(t.db('prior').prepare('SELECT content FROM turns').get()?.content).toBe('old');
  });
  it('retains old-only memories, aliases exact data across IDs, remaps history and entity links without embedding changes', async () => {
    const t = setup();
    t.vector('source', 'new-id', 'same'); t.vector('prior', 'old-id', 'same'); t.vector('prior', 'unique', 'old-only');
    t.vector('source', 'other-scope', 'scope', { user_id: 'other' }); t.vector('prior', 'scope-old', 'scope');
    t.vector('source', 'entity', 'person', { entityType: 'person', linkedMemoryIds: ['new-id'] }, true);
    t.vector('prior', 'entity', 'person', { entityType: 'person', linkedMemoryIds: ['old-id', 'unique', 'missing'] }, true);
    t.db('source', 'mem0-history.db').exec("INSERT INTO memory_history VALUES(1,'new-id',NULL,'same','ADD','then',NULL,0)");
    t.db('prior', 'mem0-history.db').exec("INSERT INTO memory_history VALUES(1,'old-id',NULL,'same','ADD','then',NULL,0); INSERT INTO memory_history VALUES(2,'unique',NULL,'old-only','ADD','later',NULL,0)");
    t.db('source', 'mem0-history.db').exec("INSERT INTO memory_history VALUES(2,'new-id','same','changed','UPDATE','later',NULL,0)");
    t.db('source', 'mem0-history.db').exec("INSERT INTO messages VALUES('new-message','exact-message','user')");
    t.db('prior', 'mem0-history.db').exec("INSERT INTO messages VALUES('old-message','exact-message','user')");
    const result = await reconcileDesktopData(t.options);
    expect(result.counts.aliases).toBe(1);
    const vectors = t.target('mem0-vectors.db');
    expect(vectors.prepare('SELECT id FROM vectors ORDER BY id').all().map(row => row.id)).toEqual(['new-id', 'other-scope', 'scope-old', 'unique']);
    expect(vectors.prepare("SELECT vector FROM vectors WHERE id='unique'").get()?.vector).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(vectors.prepare('SELECT user_id FROM memory_migrations').all()).toEqual([{ user_id: 'source' }]);
    const history = t.target('mem0-history.db');
    expect(history.prepare('SELECT COUNT(*) AS count FROM memory_history').get()?.count).toBe(3);
    expect(history.prepare("SELECT id,new_value FROM memory_history WHERE memory_id='unique'").get()).toEqual({ id: 3, new_value: 'old-only' });
    expect(history.prepare('SELECT COUNT(*) AS count FROM messages').get()?.count).toBe(1);
    const entity = t.target('mem0-vectors_entities.db').prepare('SELECT payload,vector FROM vectors').get()!;
    expect(JSON.parse(entity.payload as string).linkedMemoryIds).toEqual(['new-id', 'unique']);
    expect(entity.vector).toEqual(new Uint8Array([1, 2, 3, 4]));
    const provenance = JSON.parse(readFileSync(join(t.options.targetRoot, 'recovery', 'private-provenance.json'), 'utf8'));
    expect(provenance.aliases).toEqual({ 'old-id': 'new-id' });
  });
  it('requires explicit memory conflict policy, archives old full payload/blob and app_state, preserves preferred active', async () => {
    const t = setup(); t.vector('source', 'same-id', 'preferred'); t.vector('prior', 'same-id', 'prior-private');
    t.db('source').exec("INSERT INTO app_state VALUES('key','preferred')"); t.db('prior').exec("INSERT INTO app_state VALUES('key','old-state')");
    await expect(reconcileDesktopData(t.options)).rejects.toThrow('UNRESOLVED_DATA_CONFLICTS');
    expect(existsSync(t.options.targetRoot)).toBe(false);
    const result = await reconcileDesktopData({ ...t.options, conflictPolicy: 'prefer-source' });
    expect(result.counts.archived).toBe(2);
    expect(JSON.stringify(result)).not.toContain('prior-private');
    expect(JSON.parse(t.target('mem0-vectors.db').prepare('SELECT payload FROM vectors').get()?.payload as string).data).toBe('preferred');
    const archive = JSON.parse(readFileSync(join(t.options.targetRoot, 'recovery', 'private-provenance.json'), 'utf8'));
    expect(archive.archivedRows[0].row.payload).toContain('prior-private');
    expect(archive.archivedRows[0].row.vector.$blob).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));
    expect(t.db('prior').prepare('SELECT value FROM app_state').get()?.value).toBe('old-state');
  });
  it('refuses incompatible same-ID entities even with prefer-source policy', async () => {
    const t = setup();
    t.vector('source', 'e', 'new', { entityType: 'person' }, true); t.vector('prior', 'e', 'old', { entityType: 'person' }, true);
    await expect(reconcileDesktopData({ ...t.options, conflictPolicy: 'prefer-source' })).rejects.toThrow('UNRESOLVED_DATA_CONFLICTS');
    expect(existsSync(t.options.targetRoot)).toBe(false);
  });
});
