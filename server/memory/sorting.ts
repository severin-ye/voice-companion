import type { MemoryListOptions, MemoryView } from './types.js';
import type { MemoryLedger, MemoryRecord } from './evidence.js';

// The memory.* namespace participates in both snapshot sanitization and revision tracking.
export const MEMORY_DATES_KEY = 'memory.list-dates.v1';
type Dates = { createdAt?: string; updatedAt?: string; version?: number };
export type MemoryDateProjection = Record<string, Dates>;

/** Only explicit instants are portable between the server and offline desktop. */
export function memoryDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return undefined;
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const [hour, minute, second] = value.slice(11, 19).split(':').map(Number);
  const offset = /([+-])(\d{2}):(\d{2})$/.exec(value);
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]
    || hour > 23 || minute > 59 || second > 59 || (offset && (Number(offset[2]) > 23 || Number(offset[3]) > 59))) return undefined;
  return Number.isFinite(Date.parse(value)) ? value : undefined;
}

export function readMemoryDates(store: { getState(key: string): string | undefined }): MemoryDateProjection {
  const raw = store.getState(MEMORY_DATES_KEY);
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('记忆列表日期投影无法读取');
  return parsed as MemoryDateProjection;
}

function latestDate(...values: unknown[]): string | undefined {
  return values.map(memoryDate).filter((value): value is string => Boolean(value))
    .sort((a,b)=>Date.parse(b)-Date.parse(a))[0];
}

export function memoryListDates(ledger: MemoryLedger, id: string, indexed: Dates | undefined, projection: MemoryDateProjection): Dates {
  const record = ledger.records[id];
  const first = ledger.versions[id]?.find(version => version.version === 1);
  const legacy = record?.metadata.legacyOriginal as Dates | undefined;
  const persisted = projection[id];
  // Migration/import time is never a creation time for an older memory.
  const nativeFirst = first && !ledger.migratedIds.includes(id) && first.metadata.source !== 'independent-store-import' ? first : undefined;
  const createdAt = memoryDate(persisted?.createdAt) || memoryDate(indexed?.createdAt) || memoryDate(legacy?.createdAt) || memoryDate(nativeFirst?.recordedAt);
  const updatedAt = latestDate(indexed?.updatedAt,
    persisted?.version === record?.version ? persisted?.updatedAt : undefined,
    record && (record.version > 1 || nativeFirst) ? record.recordedAt : undefined,
    legacy?.updatedAt, legacy?.createdAt,
    !record ? persisted?.updatedAt || indexed?.createdAt : undefined);
  return { createdAt, updatedAt };
}

export function projectMemoryDates(projection: MemoryDateProjection, item: { id: string; createdAt?: string; updatedAt?: string }, record?: MemoryRecord): void {
  const previous = projection[item.id];
  projection[item.id] = {
    createdAt: memoryDate(previous?.createdAt) || memoryDate(item.createdAt),
    updatedAt: latestDate(item.updatedAt,
      record && record.version > 1 && previous?.version !== record.version ? record.recordedAt : undefined,
      previous?.updatedAt, item.createdAt),
    version: record?.version,
  };
}

export function sortMemoryList(memories: MemoryView[], options: MemoryListOptions = {}): MemoryView[] {
  const sort = options.sort || 'updated', order = options.order || 'desc';
  return [...memories].sort((a, b) => {
    let left: number | undefined, right: number | undefined;
    if (sort === 'importance') {
      const priorities: Record<string, number> = { P0: 4, P1: 3, P2: 2, P3: 1 };
      left = priorities[a.record?.priority || '']; right = priorities[b.record?.priority || ''];
    } else {
      const l = memoryDate(sort === 'created' ? a.createdAt : a.updatedAt);
      const r = memoryDate(sort === 'created' ? b.createdAt : b.updatedAt);
      left = l ? Date.parse(l) : undefined; right = r ? Date.parse(r) : undefined;
    }
    if (left === undefined || right === undefined) {
      if (left !== right) return left === undefined ? 1 : -1;
    } else if (left !== right) return order === 'asc' ? left - right : right - left;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
