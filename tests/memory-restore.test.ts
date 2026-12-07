import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
const { restoreMemoryBackup } = createRequire(import.meta.url)('../desktop/memory-restore.cjs');
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sumoer-memory-restore-'));
  const storeId = randomUUID(), snapshotId = randomUUID(), dataIdentity = '0123456789abcdef';
  const generation = join(root, 'server-memory-backups', storeId, 'generations', snapshotId);
  mkdirSync(generation, { recursive: true });
  mkdirSync(join(root, 'data')); writeFileSync(join(root, 'data', 'original'), 'never replace');
  writeFileSync(join(root, '.env.local'), 'LOCAL_TEST_CONFIG=preserved\n');
  for (const name of ['conversations.db', 'mem0-history.db', 'mem0-vectors.db', 'mem0-vectors_entities.db']) {
    const db = new DatabaseSync(join(generation, name));
    db.exec('CREATE TABLE evidence(id TEXT, body TEXT)');
    db.prepare('INSERT INTO evidence VALUES (?,?)').run('original-id', '原话与历史版本'); db.close();
  }
  writeFileSync(join(generation, 'persona.md'), '原有人设');
  const files = readdirSync(generation).map(name => { const value = readFileSync(join(generation, name)); return { name, size: value.length, sha256: createHash('sha256').update(value).digest('hex') }; });
  const manifest = { schemaVersion: 1, storeId, dataIdentity, snapshotId, revision: '7', files };
  writeFileSync(join(generation, 'manifest.json'), JSON.stringify(manifest));
  return { root, generation, manifest, input: { userDataRoot: root, generation, expectedStoreId: storeId, expectedDataIdentity: dataIdentity } };
}
describe('independent offline memory recovery', () => {
  it('restores exact databases without server access or replacing current desktop identity/data', () => {
    const f = fixture();
    try {
      const result = restoreMemoryBackup(f.input);
      expect(result.storeId).not.toBe(f.manifest.storeId);
      for (const file of f.manifest.files) expect(readFileSync(join(result.userDataRoot, 'data', file.name))).toEqual(readFileSync(join(f.generation, file.name)));
      expect(readFileSync(join(result.userDataRoot, '.env.local'), 'utf8')).toBe('LOCAL_TEST_CONFIG=preserved\n');
      expect(readFileSync(join(f.root, 'data', 'original'), 'utf8')).toBe('never replace');
      const again = restoreMemoryBackup(f.input);
      expect(again.userDataRoot).not.toBe(result.userDataRoot);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it('rejects corrupted bytes and leaves no partial restored profile', () => {
    const f = fixture();
    try {
      const target = join(f.generation, 'persona.md'), bytes = readFileSync(target); bytes[0] ^= 1; writeFileSync(target, bytes);
      expect(() => restoreMemoryBackup(f.input)).toThrow('checksum');
      expect(readdirSync(join(f.root, 'recovered-stores'))).toEqual([]);
      expect(readFileSync(join(f.root, 'data', 'original'), 'utf8')).toBe('never replace');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
  it('rejects mismatched server, traversal entries, missing files and partial index', () => {
    const f = fixture();
    try {
      expect(() => restoreMemoryBackup({ ...f.input, expectedStoreId: randomUUID() })).toThrow('identity');
      const write = () => writeFileSync(join(f.generation, 'manifest.json'), JSON.stringify(f.manifest));
      f.manifest.files[0].name = '../data'; write();
      expect(() => restoreMemoryBackup(f.input)).toThrow('entry');
      f.manifest.files = f.manifest.files.filter(file => ['conversations.db', 'persona.md', 'mem0-history.db'].includes(file.name)); write();
      expect(() => restoreMemoryBackup(f.input)).toThrow(/Missing|Incomplete/);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});
