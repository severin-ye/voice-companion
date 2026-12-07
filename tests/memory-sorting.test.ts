import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SumoerMemory } from '../server/memory.js';
import { ConversationStore } from '../server/store.js';
import { appendRecord, deriveRecord, LEDGER_KEY, readLedger } from '../server/memory/evidence.js';
import { memoryDate, sortMemoryList, projectMemoryDates, MEMORY_DATES_KEY } from '../server/memory/sorting.js';
import type { MemoryView } from '../server/memory/types.js';

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const date = (day: number) => `2026-10-${String(day).padStart(2, '0')}T00:00:00Z`;
const views = [
  { id: 'a', memory: '用户喜欢红茶', createdAt: date(1), updatedAt: date(3), record: { priority: 'P0' } },
  { id: 'b', memory: '用户喜欢绿茶', createdAt: date(2), updatedAt: date(1), record: { priority: 'P3' } },
  { id: 'c', memory: '用户喜欢白茶', createdAt: date(3), updatedAt: date(2), record: { priority: 'P1' } },
  { id: 'unknown', memory: '未知', createdAt: 'invalid', updatedAt: 'invalid' },
] as MemoryView[];
describe('memory display ordering', () => {
  it.each([
    ['importance', 'desc', ['a', 'c', 'b', 'unknown']], ['importance', 'asc', ['b', 'c', 'a', 'unknown']],
    ['created', 'desc', ['c', 'b', 'a', 'unknown']], ['created', 'asc', ['a', 'b', 'c', 'unknown']],
    ['updated', 'desc', ['a', 'c', 'b', 'unknown']], ['updated', 'asc', ['b', 'c', 'a', 'unknown']],
  ] as const)('%s %s keeps unknown dates last', (sort, order, ids) => {
    const before = structuredClone(views);
    expect(sortMemoryList(views, { sort, order }).map(item => item.id)).toEqual(ids);
    expect(views).toEqual(before);
  });
  it('uses stable IDs for equal instants and unknowns, across timezone offsets', () => {
    for (const order of ['asc', 'desc'] as const) {
      expect(sortMemoryList([
        { id: 'b', memory: '', createdAt: '2026-10-01T09:00:00+09:00' },
        { id: 'z', memory: '', createdAt: '2026-02-30T00:00:00Z' },
        { id: 'a', memory: '', createdAt: date(1) }, { id: 'y', memory: '' },
      ], { sort: 'created', order }).map(item => item.id)).toEqual(['a', 'b', 'y', 'z']);
    }
    expect(memoryDate('2026-10-01T00:00:00')).toBeUndefined();
    expect(sortMemoryList([{id:'b',memory:'',createdAt:'2026-01-01T00:00:00.123999Z'},{id:'a',memory:'',createdAt:'2026-01-01T00:00:00.123001Z'}],{sort:'created',order:'desc'}).map(m=>m.id)).toEqual(['a','b']);
    for(const invalid of ['2026-10-01T24:00:00Z','2026-10-01T00:60:00Z','2026-10-01T00:00:60Z','2026-10-01T00:00:00+24:00','2026-10-01T00:00:00+09:60'])expect(memoryDate(invalid)).toBeUndefined();
    expect(sortMemoryList(views).map(item => item.id)).toEqual(['a', 'c', 'b', 'unknown']);
  });
});

function fixture() {
  // Anonymous fixture owned by this test; teardown closes the only DB and removes its temp directory.
  const dir = mkdtempSync(join(tmpdir(), 'sumoer-sort-anonymous-'));
  const store = new ConversationStore(join(dir, 'conversations.db'));
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const item = { id: 'old', memory: '## 茶饮偏好\n\n用户喜欢红茶。', createdAt: date(1), updatedAt: date(2), metadata: { kind: 'preference' } };
  const backend = { getAll: vi.fn(async () => ({ results: [item] })), get: vi.fn(async () => item),
    update: vi.fn(async (_id: string, input: any) => { Object.assign(item, { memory: input.text, metadata: input.metadata, updatedAt: date(4) }); }),
    history: vi.fn(async () => []) };
  const service = new SumoerMemory(store, 'unused', {}, { memory: backend as any, sourceCompilation: false });
  return { store, item, service };
}
it('persists true index dates, edits retain creation, readonly no-credential snapshot returns identical dates and histories', async () => {
  const { store, service } = fixture();
  await service.upgradeLegacyMemoryRecords();
  const originals = structuredClone(readLedger(store).versions.old);
  const before = await service.list();
  expect([before[0].createdAt, before[0].updatedAt]).toEqual([date(1), date(2)]);
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(date(4));cleanup.push(()=>vi.useRealTimers());
  await service.updateCard('old', { title: '茶饮偏好', content: '用户喜欢绿茶。', kind: 'preference' });
  const after = await service.list();
  expect(after[0].createdAt).toBe(date(1));expect(Date.parse(after[0].updatedAt!)).toBe(Date.parse(date(4)));
  expect(readLedger(store).versions.old.slice(0, originals.length)).toEqual(originals);
  const ledgerBytes = store.getState(LEDGER_KEY), datesBytes = store.getState(MEMORY_DATES_KEY);
  const readonly = { getState: (key: string) => store.getState(key), independentMemoryBranches: () => [] };
  const offline = new SumoerMemory(readonly as any, 'unused', {});
  for (const sort of ['importance', 'created', 'updated'] as const) for (const order of ['asc', 'desc'] as const) {
    expect(await offline.list({ sort, order })).toEqual(await service.list({ sort, order }));
  }
  expect(await offline.history('old')).toEqual(await service.history('old'));
  expect(store.getState(LEDGER_KEY)).toBe(ledgerBytes);
  expect(store.getState(MEMORY_DATES_KEY)).toBe(datesBytes);
});
it('uses reliable native first version, retains migrated legacy dates, never substitutes migration/source dates', async () => {
  const { store } = fixture();
  const ledger = readLedger(store);
  for (const id of ['native', 'legacy', 'unknown']) {
    const record = deriveRecord(id, '用户喜欢安静地聊天。', 'preference', id === 'legacy' ? { legacyOriginal: { createdAt: date(1), updatedAt: date(2) } } : { sources: [{ role: 'user', original: '原话', quote: '原话', turnId: 1, sourceVersion: 1, at: '2000-01-01T00:00:00Z' }] });
    record.recordedAt = date(3); appendRecord(ledger, record);
    if (id !== 'native') ledger.migratedIds.push(id);
  }
  const native = { ...ledger.records.native, memory: '用户喜欢安静地聊天，也喜欢阅读。', recordedAt: date(5) };
  appendRecord(ledger, native);
  store.setState(LEDGER_KEY, JSON.stringify(ledger));
  const before = store.getState(LEDGER_KEY);
  const service = new SumoerMemory(store, 'unused', {});
  const values = Object.fromEntries((await service.list()).map(item => [item.id, item]));
  expect([values.native.createdAt, values.native.updatedAt]).toEqual([date(3), date(5)]);
  expect([values.legacy.createdAt, values.legacy.updatedAt]).toEqual([date(1), date(2)]);
  expect(values.unknown.createdAt).toBeUndefined(); expect(values.unknown.updatedAt).toBeUndefined();
  expect(store.getState(LEDGER_KEY)).toBe(before);
});

it('keeps update time when the index omits updatedAt, refreshing from the actual new ledger version', () => {
  const projection = { old: { createdAt: date(1), updatedAt: date(2), version: 1 } };
  const record = { ...deriveRecord('old', '用户喜欢绿茶。', 'preference', {}), version: 2, recordedAt: date(4) };
  projectMemoryDates(projection, { id: 'old', createdAt: date(1) }, record);
  expect(projection.old).toEqual({ createdAt: date(1), updatedAt: date(4), version: 2 });
  projectMemoryDates(projection, { id: 'old', createdAt: date(1) }, record);
  expect(projection.old.updatedAt).toBe(date(4));
});

it('uses the latest authority edit even when index dates lag, including after projection refresh', async () => {
  const {store,item,service}=fixture();await service.upgradeLegacyMemoryRecords();
  const ledger=readLedger(store), next={...ledger.records.old,priority:'P1' as const,recordedAt:date(8)};
  appendRecord(ledger,next);store.setState(LEDGER_KEY,JSON.stringify(ledger));
  expect((await service.list())[0].updatedAt).toBe(date(8));
  await service.upgradeLegacyMemoryRecords();
  const offline=new SumoerMemory({getState:(key:string)=>store.getState(key)} as any,'unused',{});
  expect((await offline.list())[0].updatedAt).toBe(date(8));expect(item.updatedAt).toBe(date(2));
});
