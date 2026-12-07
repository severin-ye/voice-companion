import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { ConversationStore } from '../server/store.js';
import { commitLedger, LEDGER_KEY, readLedger } from '../server/memory/evidence.js';

function fixture(run: (store: ConversationStore, external: DatabaseSync, own: DatabaseSync) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'sumoer-ledger-cache-')), file = join(dir, 'data.db');
  const store = new ConversationStore(file), external = new DatabaseSync(file);
  const own = (store as any).db as DatabaseSync;
  try { run(store, external, own); }
  finally { external.close(); if (own.isOpen) store.close(); rmSync(dir, { recursive: true, force: true }); }
}
const ledger = (ids: string[] = []) => JSON.stringify({ schemaVersion: 2, records: {}, versions: {}, migratedIds: ids });
const setExternal = (db: DatabaseSync, value: string) => db.prepare('INSERT INTO app_state(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(LEDGER_KEY, value);

it('hot snapshots reread only the revision and never reselect the large value', () => fixture((store, _external, own) => {
  const value = ledger(['synthetic-' + 'x'.repeat(1_000_000)]); store.setState(LEDGER_KEY, value);
  const prepare = vi.spyOn(own, 'prepare');
  try {
    const first = store.readMemoryLedgerSnapshot();
    const largeReads = () => prepare.mock.calls.filter(([sql]) => sql.includes('SELECT value FROM app_state')).length;
    expect(largeReads()).toBe(1);
    prepare.mockClear();
    const second = store.readMemoryLedgerSnapshot(); const third = store.readMemoryLedgerSnapshot();
    expect(second).toEqual(first); expect(third).toEqual(first); expect(second).not.toBe(first);
    expect(largeReads()).toBe(0);
    expect(prepare.mock.calls.map(([sql]) => sql)).toEqual([
      'SELECT revision FROM memory_ledger_revision WHERE singleton=1',
      'SELECT revision FROM memory_ledger_revision WHERE singleton=1',
    ]);
    second.value = 'caller mutation'; second.revision = -1;
    expect(store.readMemoryLedgerSnapshot()).toEqual(first);
  } finally { prepare.mockRestore(); }
}));

it('invalidates cached value and absence for external INSERT UPDATE DELETE and INSERT', () => fixture((store, external) => {
  const absent = store.readMemoryLedgerSnapshot(); expect(absent.value).toBeUndefined();
  setExternal(external, ledger(['insert']));
  const inserted = store.readMemoryLedgerSnapshot(); expect(inserted.value).toBe(ledger(['insert'])); expect(inserted.revision).toBeGreaterThan(absent.revision);
  setExternal(external, ledger(['update']));
  const updated = store.readMemoryLedgerSnapshot(); expect(updated.value).toBe(ledger(['update'])); expect(updated.revision).toBeGreaterThan(inserted.revision);
  external.prepare('DELETE FROM app_state WHERE key=?').run(LEDGER_KEY);
  const deleted = store.readMemoryLedgerSnapshot(); expect(deleted.value).toBeUndefined(); expect(deleted.revision).toBeGreaterThan(updated.revision);
  setExternal(external, ledger(['reinsert']));
  const reinserted = store.readMemoryLedgerSnapshot(); expect(reinserted.value).toBe(ledger(['reinsert'])); expect(reinserted.revision).toBeGreaterThan(deleted.revision);
}));

it('parses fresh independent mutable ledgers and preserves stale CAS rejection and atomic receipts', () => fixture((store, external, own) => {
  store.setState(LEDGER_KEY, ledger(['initial']));
  const first = readLedger(store), second = readLedger(store);
  first.migratedIds.push('only-first');
  expect(second.migratedIds).toEqual(['initial']); expect(readLedger(store).migratedIds).toEqual(['initial']);
  setExternal(external, ledger(['external']));
  expect(() => commitLedger(store, first, [{ key: 'test.stale-receipt', value: 'forbidden' }])).toThrow('记忆账本版本冲突');
  expect(store.getState('test.stale-receipt')).toBeUndefined();
  const fresh = readLedger(store); fresh.migratedIds.push('fresh');
  const prepare = vi.spyOn(own, 'prepare');
  try {
    commitLedger(store, fresh, [{ key: 'test.fresh-receipt', value: 'committed' }]);
    expect(prepare.mock.calls.some(([sql]) => sql.includes('SELECT value FROM app_state'))).toBe(false);
  } finally { prepare.mockRestore(); }
  expect(readLedger(store).migratedIds).toEqual(['external', 'fresh']); expect(store.getState('test.fresh-receipt')).toBe('committed');
}));

it('does not expose cached values after query failure or database closure', () => fixture((store, _external, own) => {
  store.setState(LEDGER_KEY, ledger()); store.readMemoryLedgerSnapshot();
  const prepare = vi.spyOn(own, 'prepare').mockImplementation(() => { throw Error('synthetic query failure'); });
  expect(() => store.readMemoryLedgerSnapshot()).toThrow('synthetic query failure'); prepare.mockRestore();
  store.close(); expect(() => store.readMemoryLedgerSnapshot()).toThrow();
}));

it('never caches uncommitted values whose revisions can be reused after rollback', () => fixture((store, external, own) => {
  store.setState(LEDGER_KEY, ledger(['committed'])); const baseline = store.readMemoryLedgerSnapshot();
  let abandonedRevision: number | undefined;
  own.exec('BEGIN IMMEDIATE');
  try {
    store.setState(LEDGER_KEY, ledger(['rolled-back']));
    const pending = store.readMemoryLedgerSnapshot(); abandonedRevision = pending.revision;
    expect(pending.value).toBe(ledger(['rolled-back']));
  } finally { own.exec('ROLLBACK'); }
  expect(Number(external.prepare('SELECT revision FROM memory_ledger_revision WHERE singleton=1').get()!.revision)).toBe(baseline.revision);
  setExternal(external, ledger(['later-committed']));
  const committed = store.readMemoryLedgerSnapshot();
  expect(committed.revision).toBe(abandonedRevision);
  expect(committed.value).toBe(ledger(['later-committed']));
}));

it('uses the atomic snapshot query when transaction state is unknown', () => fixture((store, _external, own) => {
  store.setState(LEDGER_KEY, ledger(['known'])); const baseline = store.readMemoryLedgerSnapshot();
  const prepare = vi.spyOn(own, 'prepare');
  // The real Node 24 accessor is non-configurable; this legacy-runtime facade
  // still executes every query against the actual SQLite connection.
  (store as any).db = { prepare: own.prepare.bind(own), isTransaction: undefined };
  try {
    expect(store.readMemoryLedgerSnapshot()).toEqual(baseline);
    expect(prepare.mock.calls.some(([sql]) => sql.includes('SELECT value FROM app_state'))).toBe(true);
  } finally { (store as any).db = own; prepare.mockRestore(); }
}));
