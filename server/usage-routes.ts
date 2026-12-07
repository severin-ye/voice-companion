import type { Express, Request, Response } from 'express';
import type { UsageLedger, UsageQuery } from './usage-store.js';
/** Mount only after the existing access middleware. No alternate credentials. */
export function installUsageRoutes(app: Express, ledger: UsageLedger): void {
    const handler = (fn: (query: UsageQuery) => unknown) => (req: Request, res: Response) => { res.setHeader('Cache-Control', 'no-store'); try {
        const query: Record<string, unknown> = {};
        const allowed = ['order', 'from', 'to', 'time', 'afterSeq', 'limit', 'provider', 'service', 'stage', 'environment', 'traceId', 'jobId', 'sessionId', 'status', 'model', 'responseId', 'trigger'];
        for (const [key, value] of Object.entries(req.query)) {
            if (!allowed.includes(key) || typeof value !== 'string')
                throw new Error('Invalid query');
            query[key] = ['afterSeq', 'limit'].includes(key) ? (/^\d+$/.test(value) ? Number(value) : NaN) : value;
        }
        res.json(fn(query as UsageQuery));
    }
    catch (error) {
        if (error instanceof Error && /^Invalid /.test(error.message))
            res.status(400).json({ error: 'Invalid usage query' });
        else
            res.status(503).json({ error: 'Usage ledger unavailable', health: ledger.health() });
    } };
    app.get('/api/usage/daily', handler(q => ledger.daily(q)));
    app.get('/api/usage/events', handler(q => ledger.query(q)));
    app.get('/api/usage/summary', handler(q => ledger.summary(q)));
    app.get('/api/usage/catalog', handler(q => { if (Object.keys(q).length)
        throw new Error('Invalid query'); return ledger.catalog(); }));
    app.get('/api/usage/balances', handler(q => { if (Object.keys(q).length)
        throw new Error('Invalid query'); return ledger.balances(); }));
}
