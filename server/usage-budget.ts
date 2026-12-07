import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { UsageCallInput, UsageCallResult } from './usage.js';

export type UsageBudgetStore = { getState(key: string): string | null | undefined; setState(key: string, value: string): void };
export class UsageBudgetError extends Error {
  constructor(public readonly code: 'exhausted' | 'unverifiable', message = code === 'exhausted' ? '历史补查预算不足，请求未发送' : '历史补查费用无法核实，已停止后续请求') { super(message); this.name = 'UsageBudgetError'; }
}
type Entry = { id: string; reserved: number; charged?: number; estimatedUpper?:boolean; timeoutUsageCallId?:string; state: 'pending' | 'settled' | 'unknown' };
type Journal = { version: 1; limit: number; blocked?: 'exhausted' | 'unverifiable'; lastRefusal?:{required:number;remaining:number}; entries: Entry[] };
const scope = new AsyncLocalStorage<UsageBudget>();
const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const charge = (input: number, output: number, embedding: boolean) => Math.ceil(input * (embedding ? .7 : 2) + output * 8);

/** Fixed public peak list prices, micro-CNY units, ignoring cache/free quotas.
 * DeepSeek: https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 * Ark: https://docs.volcengine.com/docs/ark/model-pricing?lang=zh
 * Rates supplied by the coordinator's 2026-11-04 verification. */
export class UsageBudget {
  private readonly key: string;
  private readonly limit: number;
  private unavailable = false;
  constructor(private readonly store: UsageBudgetStore, public readonly id: string, limitCny: number) {
    if (!id || !Number.isFinite(limitCny) || limitCny <= 0 || limitCny > 3) throw new UsageBudgetError('unverifiable');
    this.key = `sumoer.usage-budget.v1.${id}`;
    this.limit = Math.floor(limitCny * 1_000_000);
    if (this.limit < 1) throw new UsageBudgetError('unverifiable');
    const existing = store.getState(this.key);
    if (existing == null) this.write({ version: 1, limit: this.limit, entries: [] });
    else {
      const journal = this.read();
      // A previous process may have sent the request before crashing. Never release it.
      if (journal.entries.some(entry => entry.state === 'pending')) { journal.blocked = 'unverifiable'; this.write(journal); }
    }
  }
  private read(): Journal {
    if (this.unavailable) throw new UsageBudgetError('unverifiable');
    try {
      const journal = JSON.parse(this.store.getState(this.key) || 'null') as Journal;
      if (!journal || journal.version !== 1 || journal.limit !== this.limit || !Array.isArray(journal.entries)
        || (journal.blocked !== undefined && !['exhausted', 'unverifiable'].includes(journal.blocked))
        || journal.entries.some(e => !e || typeof e.id !== 'string' || !integer(e.reserved) || !['pending','settled','unknown'].includes(e.state) || (e.state === 'settled' && (!integer(e.charged) || e.charged > e.reserved)))
        || new Set(journal.entries.map(e => e.id)).size !== journal.entries.length) throw new Error();
      if (!integer(this.used(journal)) || this.used(journal) > this.limit) throw new Error();
      return journal;
    } catch { throw new UsageBudgetError('unverifiable'); }
  }
  private write(journal: Journal) {
    try { this.store.setState(this.key, JSON.stringify(journal)); }
    catch { this.unavailable = true; throw new UsageBudgetError('unverifiable'); }
  }
  private used(journal: Journal) { return journal.entries.reduce((sum, e) => sum + (e.state === 'settled' ? e.charged! : e.reserved), 0); }
  getStatus() {
    const j = this.read(), used = this.used(j), reserved = j.entries.filter(e => e.state !== 'settled').reduce((sum,e) => sum + e.reserved, 0);
    return { id: this.id, limitCny: this.limit / 1e6, committedCny: used / 1e6, reservedCny: reserved / 1e6, settledCny: (used-reserved) / 1e6, remainingCny: (this.limit-used) / 1e6, blocked: j.blocked, status: j.blocked ?? (used === this.limit ? 'exhausted' : 'available'), calls: j.entries.length, upperBoundCalls:j.entries.filter(e=>e.estimatedUpper).length };
  }
  assertUsable(): void { const j = this.read(); if (j.blocked) throw new UsageBudgetError(j.blocked); if (this.used(j) >= this.limit) throw new UsageBudgetError('exhausted'); }
  assertAvailable(): void { this.assertUsable(); }
  /** A smaller request may be retried, but no charge/reservation is released. */
  retryExhausted():void {
    const j=this.read();if(j.blocked!=='exhausted'||this.used(j)>=this.limit||j.entries.some(e=>e.state!=='settled'))throw new UsageBudgetError('unverifiable');
    delete j.blocked;this.write(j);
  }
  /** Resume the one pre-17.2.3 transport timeout only after matching the full
   * immutable usage sequence. Charge its ENTIRE reserve; never reclaim money. */
  resumeLastTimeout(events:ReadonlyArray<Record<string,unknown>>):void {
    const j=this.read(),last=j.entries.at(-1),event=events.at(-1);
    if(j.blocked!=='unverifiable'||!last||last.state!=='unknown'||events.length!==j.entries.length
      ||j.entries.slice(0,-1).some(e=>e.state!=='settled')||!event||event.status!=='error'||event.errorCode!=='timeout'
      ||event.provider!=='ark'||event.service!=='embedding'||event.model!=='doubao-embedding-vision-251215'||event.endpointHost!=='ark.cn-beijing.volces.com')throw new UsageBudgetError('unverifiable');
    for(let i=0;i<events.length-1;i++){
      const e=events[i],u=e.usage as Record<string,unknown>|undefined,embedding=e.provider==='ark';
      if(e.status!=='success'||!u||!integer(u.inputTokens)||(!embedding&&!integer(u.outputTokens))
        ||charge(u.inputTokens,embedding?0:u.outputTokens as number,embedding)!==j.entries[i].charged)throw new UsageBudgetError('unverifiable');
    }
    last.state='settled';last.charged=last.reserved;last.estimatedUpper=true;last.timeoutUsageCallId=String(event.id);delete j.blocked;this.write(j);
  }
  reserve(input: UsageCallInput): (result: UsageCallResult) => void {
    this.assertUsable();
    const j = this.read();
    const embedding = input.provider === 'ark' && input.service === 'embedding' && input.model === 'doubao-embedding-vision-251215' && input.endpointHost === 'ark.cn-beijing.volces.com';
    const chat = input.provider === 'deepseek' && input.service === 'chat' && input.model === 'deepseek-flash' && input.endpointHost === 'api.deepseek.com' && (input.thinking === false || input.thinking === 'disabled') && integer(input.maxTokens) && input.maxTokens > 0;
    if ((!chat && !embedding) || input.endpointProtocol !== 'https:' || (input.endpointPort !== undefined && input.endpointPort !== '') || !integer(input.inputTokenUpperBound) || input.inputTokenUpperBound === 0) {
      j.blocked = 'unverifiable'; this.write(j); throw new UsageBudgetError('unverifiable');
    }
    // 10% reserve margin for provider framing; actual settlement uses full peak list rates.
    const amount = Math.ceil(charge(input.inputTokenUpperBound, chat ? input.maxTokens! : 0, embedding) * 1.1);
    if (!integer(amount)) {j.blocked='unverifiable';this.write(j);throw new UsageBudgetError('unverifiable');}
    if (this.used(j) + amount > this.limit) {
      // Refuse this request, not other smaller requests that fit the same cap.
      // No reservation or charge is released, including concurrent requests.
      j.lastRefusal={required:amount,remaining:this.limit-this.used(j)};this.write(j);throw new UsageBudgetError('exhausted');
    }
    const id = randomUUID(); j.entries.push({ id, reserved: amount, state: 'pending' }); this.write(j);
    let finished = false;
    return result => {
      if (finished) return;
      finished = true;
      const current = this.read(), entry = current.entries.find(e => e.id === id);
      if (!entry || entry.state !== 'pending') throw new UsageBudgetError('unverifiable');
      const units = result.usage, tokens = units?.inputTokens, output = embedding ? 0 : units?.outputTokens;
      // A known transport timeout still has a pre-reserved maximum. Count all
      // of it as spent; Ark's one existing fallback must reserve again.
      if(result.status==='error'&&result.errorCode==='timeout'){
        entry.state='settled';entry.charged=entry.reserved;entry.estimatedUpper=true;this.write(current);return;
      }
      const complete = result.status === 'success' && result.measurement === 'provider' && result.providerUsageComplete !== false && integer(tokens) && integer(output)
        && tokens <= input.inputTokenUpperBound! && (embedding || output <= input.maxTokens!)
        && (units?.totalTokens === undefined || (integer(units.totalTokens) && units.totalTokens === tokens + output));
      const actual = complete ? charge(tokens!, output!, embedding) : undefined;
      if (actual === undefined || actual > entry.reserved) { entry.state = 'unknown'; current.blocked = 'unverifiable'; this.write(current); throw new UsageBudgetError('unverifiable'); }
      entry.state = 'settled'; entry.charged = actual; this.write(current);
    };
  }
}
export function createUsageBudget(store: UsageBudgetStore, id: string, limitCny: number): UsageBudget { return new UsageBudget(store, id, limitCny); }
export function withUsageBudget<T>(budget: UsageBudget, fn: () => T): T { budget.assertUsable(); return scope.run(budget, fn); }
export function reserveUsageBudget(input: UsageCallInput): ((result: UsageCallResult) => void) | undefined { return scope.getStore()?.reserve(input); }
