import { AsyncLocalStorage } from 'node:async_hooks';
import type { GrowthRecord } from './store.js';

const currentScope = new AsyncLocalStorage<GrowthResponseScope>();
export const growthRecordToken = (record: GrowthRecord) => JSON.stringify([record.id, record.sequence, record.sources.map(source => [source.turnId, source.version])]);
const token = growthRecordToken;
export type GrowthResponseReceipt = ReadonlyArray<{ claimId: string; sourceToken: string }>;

/** Evidence of supplied context, not causal influence or audio heard by the user. */
export function getGrowthResponseReceipt(): GrowthResponseReceipt {
  return currentScope.getStore()?.receipt() ?? [];
}

/** Tracks only records actually consumed by this response, never persona/owner text. */
export function consumeGrowthRecords(records: GrowthRecord[], readCurrent: (id: string) => GrowthRecord | undefined): void {
  currentScope.getStore()?.consume(records, readCurrent);
}

export function checkGrowthResponseSources(): boolean { return currentScope.getStore()?.check() ?? true; }

export class GrowthResponseScope {
  private readonly sources = new Map<string, { token: string; read: (id: string) => GrowthRecord | undefined }>();
  private timer?: NodeJS.Timeout;
  private disposed = false;
  private invalid = false;
  constructor(private readonly onInvalidated: () => void) {}
  run<T>(work: () => T): T { return currentScope.run(this, work); }
  receipt(): GrowthResponseReceipt {
    if (this.disposed || !this.check()) return [];
    return Array.from(this.sources, ([claimId, source]) => ({ claimId, sourceToken: source.token }));
  }
  consume(records: GrowthRecord[], read: (id: string) => GrowthRecord | undefined): void {
    if (this.disposed || this.invalid) return;
    for (const record of records) {
      const previous = this.sources.get(record.id);
      if (previous && previous.token !== token(record)) { this.invalidate(); return; }
      this.sources.set(record.id, { token: token(record), read });
    }
    if (this.sources.size && !this.timer) {
      this.timer = setInterval(() => this.check(), 100);
      this.timer.unref();
    }
    this.check();
  }
  check(): boolean {
    if (this.invalid) return false;
    if (this.disposed) return true;
    try {
      for (const [id, bound] of this.sources) {
        const record = bound.read(id);
        if (!record?.active || token(record) !== bound.token) { this.invalidate(); return false; }
      }
    } catch { this.invalidate(); return false; }
    return true;
  }
  private invalidate(): void {
    if (this.invalid || this.disposed) return;
    this.invalid = true;
    clearInterval(this.timer); this.timer = undefined;
    this.onInvalidated();
  }
  dispose(): void { this.disposed = true; clearInterval(this.timer); this.timer = undefined; this.sources.clear(); }
}
