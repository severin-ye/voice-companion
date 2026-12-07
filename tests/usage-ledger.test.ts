import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { UsageLedger, setUsageLedger, startUsageCall, withUsageContext } from '../server/usage.js';
import { estimateUsagePrice } from '../server/usage-pricing.js';
import { installUsageRoutes } from '../server/usage-routes.js';
const dirs: string[] = [];
const ledgers: UsageLedger[] = [];
function setup() { const dir = mkdtempSync(join(tmpdir(), 'usage-')); dirs.push(dir); const path = join(dir, 'usage.sqlite'); const ledger = new UsageLedger(path); ledgers.push(ledger); setUsageLedger(ledger); return { ledger, path }; }
afterEach(() => { setUsageLedger(undefined); for (const l of ledgers.splice(0))
    l.close(); for (const d of dirs.splice(0))
    rmSync(d, { recursive: true, force: true }); });
describe('usage ledger', () => {
    it('persists started, finishes once, excludes arbitrary payloads, and recovers interrupted calls', () => {
        const { ledger, path } = setup();
        const c = startUsageCall({ provider: 'deepseek', service: 'chat', model: 'deepseek-flash', endpointHost: 'api.deepseek.com' });
        expect(ledger.query().events[0].status).toBe('started');
        c.finish({ status: 'success', usage: { inputTokens: 10, outputTokens: 2, prompt: 'secret' } as any });
        c.finish({ status: 'error' });
        startUsageCall({ provider: 'tts', service: 'tts' });
        ledger.close();
        const reopened = new UsageLedger(path);
        ledgers.push(reopened);
        const rows = reopened.query().events;
        expect(rows).toHaveLength(2);
        expect(rows[0].status).toBe('success');
        expect(rows[1].status).toBe('interrupted');
        expect(JSON.stringify(rows)).not.toContain('secret');
        expect(rows[1].price.estimated).toBeNull();
    });
    it('isolates merged async contexts and incremental update sequences', async () => {
        const { ledger } = setup();
        await Promise.all(['a', 'b'].map(sessionId => withUsageContext({ sessionId, environment: 'acceptance' }, async () => { await new Promise(r => setTimeout(r, sessionId === 'a' ? 5 : 0)); withUsageContext({ stage: 'nested' }, () => startUsageCall({ provider: 'x', service: 'y' }).finish({ status: 'cancelled' })); })));
        expect(ledger.query({ sessionId: 'a' }).events[0]).toMatchObject({ stage: 'nested', environment: 'acceptance', status: 'cancelled' });
        const page = ledger.query({ limit: 1 });
        expect(page.hasMore).toBe(true);
        expect(ledger.query({ afterSeq: page.cursor }).events).toHaveLength(1);
        const cursor = ledger.query().cursor;
        const c = startUsageCall({ provider: 'x', service: 'z' });
        const startedCursor = ledger.query({ afterSeq: cursor }).cursor;
        c.finish({ status: 'error' });
        expect(ledger.query({ afterSeq: startedCursor }).events[0].status).toBe('error');
    });
    it('validates ranges, filters safely, summarizes unknown and write failures', () => {
        const { ledger } = setup();
        startUsageCall({ provider: 'x', service: 'y' }).finish({ status: 'cancelled' });
        expect(() => ledger.query({ limit: 201 })).toThrow();
        expect(() => ledger.query({ from: '2020-01-01', to: '2026-01-01' })).toThrow();
        expect(ledger.query({ provider: "' OR 1=1 --" }).events).toHaveLength(0);
        expect(ledger.summary().totals).toMatchObject({ calls: 1, unknownCostCalls: 1, cancelled: 1, estimatedTotal: null, missingUnits: { inputTokens: 1 } });
        ledger.close();
        expect(() => startUsageCall({ provider: 'x', service: 'y' }).finish({ status: 'error' })).not.toThrow();
        expect(ledger.health().failedWrites).toBeGreaterThan(0);
    });
    it('clears explicitly undefined parent context and groups by trigger', () => { const { ledger } = setup(); withUsageContext({ sessionId: 'parent', responseId: 'parent-response' }, () => withUsageContext({ sessionId: undefined, responseId: undefined, trigger: 'startup' }, () => startUsageCall({ provider: 'x', service: 'y' }).finish({ status: 'error' }))); expect(ledger.query().events[0].sessionId).toBeUndefined(); expect(ledger.query({ trigger: 'startup' }).events).toHaveLength(1); expect(ledger.summary().groups[0].trigger).toBe('startup'); });
    it('stores balance snapshots without credentials or arbitrary fields', () => { const { ledger } = setup(); ledger.recordBalance({ provider: 'deepseek', observedAt: new Date().toISOString(), isAvailable: true, balances: [{ currency: 'CNY', totalBalance: -20 }], secret: 'nope' } as any); expect(ledger.balances().snapshots[0].balances[0].totalBalance).toBe(-20); expect(JSON.stringify(ledger.balances())).not.toContain('nope'); });
    it('serves bounded no-store read-only APIs and rejects invalid inputs', async () => {
        const { ledger } = setup();
        const app = express();
        installUsageRoutes(app, ledger);
        const server = app.listen(0, '127.0.0.1');
        await new Promise<void>(r => server.once('listening', r));
        const address = server.address() as {
            port: number;
        };
        try {
            for (const route of ['events', 'summary', 'catalog', 'balances']) {
                const res = await fetch(`http://127.0.0.1:${address.port}/api/usage/${route}`);
                expect(res.status).toBe(200);
                expect(res.headers.get('cache-control')).toBe('no-store');
            }
            expect((await fetch(`http://127.0.0.1:${address.port}/api/usage/events?limit=999`)).status).toBe(400);
        }
        finally {
            await new Promise<void>((r, j) => server.close(e => e ? j(e) : r()));
        }
    });
});
describe('verified price estimate', () => {
    const call = { provider: 'deepseek', service: 'chat', model: 'deepseek-flash', endpointHost: 'api.deepseek.com', startedAt: '2026-10-28T02:00:00.000Z' };
    it('uses peak uncertainty and never double counts reasoning', () => { const p = estimateUsagePrice(call, { inputTokens: 1000000, cacheHitTokens: 200000, cacheMissTokens: 800000, outputTokens: 1000000, reasoningTokens: 999999 }); expect(p.min).toBeCloseTo(4.804); expect(p.max).toBeCloseTo(9.608); expect(p.estimated).toBeNull(); });
    it('keeps missing usage, old dates, custom endpoints and cancelled unknown', () => { for (const c of [{ ...call, endpointHost: 'custom.example' }, { ...call, startedAt: '2026-10-27T00:00:00Z' }, { ...call, model: 'unknown' }])
        expect(estimateUsagePrice(c, { inputTokens: 1, outputTokens: 1 }).estimated).toBeNull(); expect(estimateUsagePrice(call, {}).min).toBeNull(); });
    it('ranges unknown cache split and uses offpeak exact prices', () => { const p = estimateUsagePrice({ ...call, startedAt: '2026-10-31T02:00:00Z' }, { inputTokens: 1000000, outputTokens: 1000000 }); expect(p.min).toBe(4.02); expect(p.max).toBe(5); const exact = estimateUsagePrice({ ...call, startedAt: '2026-10-31T02:00:00Z' }, { inputTokens: 10, cacheHitTokens: 0, cacheMissTokens: 10, outputTokens: 10 }); expect(exact.estimated).toBeCloseTo(.00005); });
});
