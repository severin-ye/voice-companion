import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { estimateUsagePrice, PRICE_CATALOG, OTHER_PRICE_REFERENCES, type PriceSnapshot, type UsageUnits } from './usage-pricing.js';
import type { UsageCallInput, UsageCallResult, UsageContext } from './usage.js';
const DAY = 86400000;
const unitKeys = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheHitTokens', 'cacheMissTokens', 'reasoningTokens', 'inputAudioMs', 'outputAudioMs', 'inputCharacters', 'outputBytes', 'requests', 'billableRequests'] as const;
const filterKeys = ['provider', 'service', 'stage', 'environment', 'traceId', 'jobId', 'sessionId', 'status', 'model', 'responseId', 'trigger'] as const;
export type UsageQuery = {
    order?: 'asc'|'desc';
    from?: string;
    to?: string;
    time?: string;
    afterSeq?: number;
    limit?: number;
} & Partial<Record<typeof filterKeys[number], string>>;
export type UsageEvent = {
    id: string;
    seq: number;
    startedAt: string;
    endedAt?: string;
    durationMs?: number;
    provider: string;
    service: string;
    status: 'started' | 'interrupted' | 'success' | 'error' | 'cancelled';
    stage: string;
    environment: 'production' | 'acceptance';
    model?: string;
    usage?: UsageUnits;
    measurement?: string;
    price: PriceSnapshot;
} & Record<string, unknown>;
export type BalanceInput = {
    provider: string;
    observedAt: string;
    isAvailable: boolean;
    balances: {
        currency: string;
        totalBalance: number;
        grantedBalance?: number;
        toppedUpBalance?: number;
    }[];
};
function label(value: unknown, max = 160): string | undefined { return typeof value === 'string' && value.length > 0 && value.length <= max && /^[\p{L}\p{N}_.:/@+ -]+$/u.test(value) ? value : undefined; }
function amount(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined; }
function number(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined; }
function units(value: UsageUnits | undefined): UsageUnits { const clean: UsageUnits = {}; for (const key of unitKeys) {
    const n = number(value?.[key]);
    if (n !== undefined)
        clean[key] = n;
} return clean; }
export class UsageLedger {
    private db: DatabaseSync;
    private failedWrites = 0;
    private lastWriteFailureAt: string | null = null;
    private closed = false;
    private now: () => Date;
    constructor(path: string, options: {
        now?: () => Date;
    } = {}) {
        this.now = options.now ?? (() => new Date());
        if (path !== ':memory:')
            mkdirSync(dirname(path), { recursive: true });
        this.db = new DatabaseSync(path);
        this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS usage_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS usage_sequence(seq INTEGER PRIMARY KEY AUTOINCREMENT); CREATE TABLE IF NOT EXISTS usage_events(id TEXT PRIMARY KEY,seq INTEGER NOT NULL UNIQUE,startedAt TEXT NOT NULL,provider TEXT NOT NULL,service TEXT NOT NULL,stage TEXT NOT NULL,environment TEXT NOT NULL,status TEXT NOT NULL,data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS usage_time ON usage_events(startedAt); CREATE INDEX IF NOT EXISTS usage_seq ON usage_events(seq); CREATE TABLE IF NOT EXISTS usage_balances(seq INTEGER PRIMARY KEY AUTOINCREMENT,provider TEXT NOT NULL,observedAt TEXT NOT NULL,data TEXT NOT NULL);`);
        const version = this.db.prepare("SELECT value FROM usage_meta WHERE key='schemaVersion'").get() as {
            value: string;
        } | undefined;
        if (version && version.value !== '1') {
            this.db.close();
            throw new Error('Unsupported usage schema version');
        }
        this.db.prepare('INSERT OR IGNORE INTO usage_meta(key,value) VALUES(?,?)').run('schemaVersion', '1');
        this.db.prepare('INSERT OR IGNORE INTO usage_meta(key,value) VALUES(?,?)').run('recordingStartedAt', this.now().toISOString());
        this.write(() => { const unfinished = this.db.prepare("SELECT data FROM usage_events WHERE status='started'").all() as {
            data: string;
        }[]; for (const row of unfinished) {
            const event = JSON.parse(row.data) as UsageEvent;
            event.status = 'interrupted';
            event.recoveredAt = this.now().toISOString();
            event.price = { ...event.price, estimated: null, min: null, max: null, reason: 'interrupted-usage-unknown' };
            this.save(event);
        } });
    }
    private write(fn: () => void): void { try {
        this.db.exec('BEGIN IMMEDIATE');
        fn();
        this.db.exec('COMMIT');
    }
    catch {
        try {
            this.db.exec('ROLLBACK');
        }
        catch { /* closed or unavailable */ }
        this.failedWrites++;
        this.lastWriteFailureAt = this.now().toISOString();
        console.error('[usage-ledger] write failed; usage coverage incomplete');
    } }
    private nextSeq(): number { return Number(this.db.prepare('INSERT INTO usage_sequence DEFAULT VALUES').run().lastInsertRowid); }
    private save(event: UsageEvent): void { event.seq = this.nextSeq(); this.db.prepare('INSERT INTO usage_events(id,seq,startedAt,provider,service,stage,environment,status,data) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET seq=excluded.seq,status=excluded.status,data=excluded.data').run(event.id, event.seq, event.startedAt, event.provider, event.service, event.stage, event.environment, event.status, JSON.stringify(event)); }
    start(id: string, input: UsageCallInput & UsageContext): void {
        this.write(() => {
            const clean: Record<string, unknown> = {};
            for (const key of ['model', 'voice', 'endpointHost', 'sessionId', 'responseId', 'jobId', 'traceId', 'trigger'] as const) {
                const value = label(input[key]);
                if (value !== undefined)
                    clean[key] = value;
            }
            for (const key of ['inputChars', 'inputAudioMs', 'maxTokens'] as const) {
                const value = number(input[key]);
                if (value !== undefined)
                    clean[key] = value;
            }
            if (typeof input.thinking === 'boolean')
                clean.thinking = input.thinking;
            else if (label(input.thinking, 32))
                clean.thinking = label(input.thinking, 32);
            const startedAt = this.now().toISOString(), provider = label(input.provider) ?? 'unknown', service = label(input.service) ?? 'unknown';
            const event: UsageEvent = { ...clean, id, seq: 0, provider, service, startedAt, stage: label(input.stage) ?? 'unattributed', environment: input.environment === 'acceptance' ? 'acceptance' : 'production', status: 'started', price: estimateUsagePrice({ provider, service, model: clean.model as string | undefined, endpointHost: clean.endpointHost as string | undefined, startedAt }) };
            this.save(event);
        });
    }
    finish(id: string, result: UsageCallResult): void {
        this.write(() => {
            const row = this.db.prepare('SELECT data FROM usage_events WHERE id=?').get(id) as {
                data: string;
            } | undefined;
            if (!row)
                return;
            const event = JSON.parse(row.data) as UsageEvent;
            if (event.status !== 'started')
                return;
            event.status = ['success', 'error', 'cancelled'].includes(result.status) ? result.status : 'error';
            event.endedAt = this.now().toISOString();
            event.durationMs = Math.max(0, Date.parse(event.endedAt) - Date.parse(event.startedAt));
            for (const key of ['requestId', 'finishReason', 'errorCode'] as const) {
                const value = label(result[key]);
                if (value !== undefined)
                    event[key] = value;
            }
            if (Number.isInteger(result.httpStatus) && result.httpStatus! >= 100 && result.httpStatus! <= 599)
                event.httpStatus = result.httpStatus;
            event.usage = units(result.usage);
            event.measurement = ['provider', 'local', 'mixed', 'missing'].includes(result.measurement ?? '') ? result.measurement : 'missing';
            event.price = estimateUsagePrice({ provider: event.provider, service: event.service, model: event.model, endpointHost: event.endpointHost as string | undefined, startedAt: event.startedAt,status:event.status,httpStatus:event.httpStatus as number|undefined,inputChars:event.inputChars as number|undefined }, event.usage);
            this.save(event);
        });
    }
    health() { return { failedWrites: this.failedWrites, lastWriteFailureAt: this.lastWriteFailureAt, writeCoverageComplete: this.failedWrites === 0 }; }
    private selection(query: UsageQuery = {}) {
        if(query.order!==undefined&&!['asc','desc'].includes(query.order))throw new Error('Invalid usage order');
        const now = this.now().valueOf(), to = query.to === undefined ? now : Date.parse(query.to), from = query.from === undefined ? to - 7 * DAY : Date.parse(query.from);
        if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || to - from > 31 * DAY)
            throw new Error('Invalid usage time range (maximum 31 days)');
        if (query.time !== undefined && query.time !== 'startedAt')
            throw new Error('Invalid usage time field');
        const limit = query.limit ?? 100, afterSeq = query.afterSeq ?? 0;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(afterSeq) || afterSeq < 0)
            throw new Error('Invalid usage pagination');
        const clauses = ['startedAt>=?', 'startedAt<=?', 'seq>?'];
        const values: (string | number)[] = [new Date(from).toISOString(), new Date(to).toISOString(), afterSeq];
        for (const key of filterKeys)
            if (query[key] !== undefined) {
                const value = query[key];
                if (typeof value !== 'string' || value.length > 160)
                    throw new Error('Invalid usage filter');
                if (key === 'environment' && !['production', 'acceptance'].includes(value))
                    throw new Error('Invalid environment');
                if (key === 'status' && !['started', 'success', 'error', 'cancelled', 'interrupted'].includes(value))
                    throw new Error('Invalid status');
                clauses.push(`${['provider', 'service', 'stage', 'environment', 'status'].includes(key) ? key : `json_extract(data,'$.${key}')`}=?`);
                values.push(value);
            }
        return { where: clauses.join(' AND '), values, limit, afterSeq, range: { from: new Date(from).toISOString(), to: new Date(to).toISOString() } };
    }
    query(query: UsageQuery = {}) { const s = this.selection(query), rows = this.db.prepare(`SELECT data FROM usage_events WHERE ${s.where} ORDER BY seq ${query.order==='desc'?'DESC':'ASC'} LIMIT ?`).all(...s.values, s.limit + 1) as {
        data: string;
    }[]; const hasMore = rows.length > s.limit; const events = rows.slice(0, s.limit).map(r => JSON.parse(r.data) as UsageEvent); return { schemaVersion: 1, events, cursor: Math.max(s.afterSeq,...events.map(e=>e.seq)), hasMore, range: s.range, health: this.health() }; }
    summary(query: UsageQuery = {}, daily = false) {
        const s = this.selection(daily ? { ...query, afterSeq: 0 } : query);
        const delta = daily && query.afterSeq !== undefined ? this.selection({ ...query, status: undefined }) : undefined;
        const changed = delta ? this.db.prepare(`SELECT DISTINCT substr(datetime(startedAt,'+9 hours'),1,10) AS date FROM usage_events WHERE ${delta.where}`).all(...delta.values).map(row => row.date as string) : undefined;
        if (changed) { s.where += changed.length ? ` AND substr(datetime(startedAt,'+9 hours'),1,10) IN (${changed.map(() => '?').join(',')})` : ' AND 0'; s.values.push(...changed); }
        type Aggregate = {
            calls: number;
            started: number;
            interrupted: number;
            success: number;
            error: number;
            cancelled: number;
            unknownCostCalls: number;
            knownEstimateCalls: number;
            estimatedMin: number;
            estimatedMax: number;
            estimatedTotal: number | null;
            usage: UsageUnits;
            unknownUsageCalls: number;
            missingUnits: Record<string, number>;
        };
        const blank = (): Aggregate => ({ calls: 0, started: 0, interrupted: 0, success: 0, error: 0, cancelled: 0, unknownCostCalls: 0, knownEstimateCalls: 0, estimatedMin: 0, estimatedMax: 0, estimatedTotal: 0, usage: {}, unknownUsageCalls: 0, missingUnits: {} });
        const totals = blank();
        const groups = new Map<string, Aggregate & {
            provider: string;
            service: string;
            stage: string;
            model: string | null;
            environment: string;
            trigger: string | null;
        }>();
        const add = (a: Aggregate, e: UsageEvent) => { a.calls++; a[e.status]++; if (!e.usage || Object.keys(e.usage).length === 0)
            a.unknownUsageCalls++; for (const k of unitKeys) {
            if (e.usage?.[k] !== undefined)
                a.usage[k] = (a.usage[k] ?? 0) + e.usage[k]!;
            else
                a.missingUnits[k] = (a.missingUnits[k] ?? 0) + 1;
        } if (e.price.min === null || e.price.max === null) {
            a.unknownCostCalls++;
            a.estimatedTotal = null;
        }
        else {
            a.knownEstimateCalls++;
            a.estimatedMin += e.price.min;
            a.estimatedMax += e.price.max;
            if (e.price.estimated === null)
                a.estimatedTotal = null;
            else if (a.estimatedTotal !== null)
                a.estimatedTotal += e.price.estimated;
        } };
        for (const row of this.db.prepare(`SELECT data FROM usage_events WHERE ${s.where}`).iterate(...s.values)) {
            const e = JSON.parse(row.data as string) as UsageEvent;
            const dimensions = { ...(daily ? { date: new Date(Date.parse(e.startedAt) + 9 * 3600000).toISOString().slice(0, 10) } : {}), provider: e.provider, service: e.service, stage: e.stage, model: e.model ?? null, environment: e.environment, trigger: typeof e.trigger === 'string' ? e.trigger : null };
            const key = JSON.stringify(dimensions);
            let group = groups.get(key);
            if (!group) {
                group = { ...blank(), ...dimensions };
                groups.set(key, group);
            }
            add(group, e);
            add(totals, e);
        }
        return { ...(daily ? { replacementDays: changed ?? [...new Set([...groups.values()].map(g => (g as typeof g & {date:string}).date))] } : {}), schemaVersion: 1, timeZone: 'Asia/Seoul', cursor: Number((this.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM usage_events').get() as {seq:number}).seq), currency: 'CNY', totals, groups: [...groups.values()], range: s.range, health: this.health(), costNotice: 'estimatedMin/Max sum only known estimates; unknownCostCalls are excluded. estimatedTotal is null unless all calls have exact estimates. Estimates are not account deductions.' };
    }
    daily(query: UsageQuery = {}) {
        // The aggregate and cursor must describe one SQLite snapshot even if another
        // process appends to the ledger. Replacement days contain full day groups,
        // not additive deltas (started calls receive new sequences when finished).
        this.db.exec('BEGIN');
        try {
            const summary = this.summary(query, true);
            const result = { ...summary, replacementDays: summary.replacementDays!, recordingStartedAt: this.catalog().coverage.recordingStartedAt };
            this.db.exec('COMMIT');
            return result;
        } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    recordBalance(input: BalanceInput): void { this.write(() => { const provider = label(input.provider); const date = Date.parse(input.observedAt); if (!provider || !Number.isFinite(date) || !Array.isArray(input.balances) || input.balances.length > 20)
        throw new Error('Invalid balance snapshot'); const balances = input.balances.map(b => { const currency = label(b.currency, 10), totalBalance = amount(b.totalBalance); if (!currency || totalBalance === undefined)
        throw new Error('Invalid balance'); return { currency, totalBalance, ...(amount(b.grantedBalance) === undefined ? {} : { grantedBalance: b.grantedBalance }), ...(amount(b.toppedUpBalance) === undefined ? {} : { toppedUpBalance: b.toppedUpBalance }) }; }); const observedAt = new Date(date).toISOString(); const clean = { provider, observedAt, isAvailable: input.isAvailable === true, balances, scope: 'account', source: 'provider-balance-api' }; this.db.prepare('INSERT INTO usage_balances(provider,observedAt,data) VALUES(?,?,?)').run(provider, observedAt, JSON.stringify(clean)); }); }
    balances() { const rows = this.db.prepare('SELECT data FROM usage_balances ORDER BY seq DESC LIMIT 200').all() as {
        data: string;
    }[]; return { schemaVersion: 1, snapshots: rows.map(r => JSON.parse(r.data) as BalanceInput), scope: 'account', notice: 'Account balances are not project consumption; queries never refresh remotely.', health: this.health() }; }
    catalog() { const row = this.db.prepare("SELECT value FROM usage_meta WHERE key='recordingStartedAt'").get() as {
        value: string;
    }; return { schemaVersion: 1, paging: { defaultLimit: 100, maxLimit: 200, defaultDays: 7, maxDays: 31, cursor: 'afterSeq; updates receive a new seq; upsert events by id' }, filters: ['order', 'from', 'to', 'afterSeq', 'limit', ...filterKeys], coverage: { recordingStartedAt: row.value, historicalUsage: 'not-recorded-before-recording-start', startedCalls: 'stored-before-request', recovery: 'unfinished calls become interrupted on startup', ...this.health() }, pricing: PRICE_CATALOG, otherPriceReferences:OTHER_PRICE_REFERENCES, exclusions: ['Provider invoices, prepaid packages and discounts are not imported','Cloud hosting, network and storage fixed bills need separate billing evidence','Other projects sharing the account are not attributable from balance alone'], privacy: 'Metadata and numeric usage whitelist only; no prompts, responses, audio, credentials, or raw provider errors.' }; }
    close(): void { if (!this.closed) {
        this.db.close();
        this.closed = true;
    } }
}
