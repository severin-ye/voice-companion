import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { UsageLedger } from './usage-store.js';
import { reserveUsageBudget } from './usage-budget.js';
import type { UsageUnits } from './usage-pricing.js';
export { UsageLedger } from './usage-store.js';
export type UsageContext = {
    stage?: string;
    sessionId?: string;
    responseId?: string;
    jobId?: string;
    trigger?: string;
    environment?: 'production' | 'acceptance';
    traceId?: string;
};
export type UsageCallInput = {
    provider: string;
    service: string;
    model?: string;
    voice?: string;
    inputChars?: number;
    inputAudioMs?: number;
    maxTokens?: number;
    thinking?: boolean | string;
    endpointHost?: string;
    endpointProtocol?: string;
    endpointPort?: string;
    inputTokenUpperBound?: number;
};
export type UsageCallResult = {
    status: 'success' | 'error' | 'cancelled';
    httpStatus?: number;
    requestId?: string;
    finishReason?: string;
    errorCode?: string;
    usage?: UsageUnits;
    measurement?: 'provider' | 'local' | 'mixed' | 'missing';
    providerUsageComplete?: boolean;
};
const context = new AsyncLocalStorage<UsageContext>();
let ledger: UsageLedger | undefined;
export function withUsageContext<T>(ctx: UsageContext, fn: () => T): T { return context.run({ ...context.getStore(), ...ctx }, fn); }
export function setUsageLedger(value: UsageLedger | undefined): void { ledger = value; }
/** Store fixed categories only, never upstream error messages or private bodies. */
export function usageErrorCode(error:unknown,signal?:AbortSignal,httpStatus?:number):string{
 if(httpStatus===401||httpStatus===403)return 'authentication';
 if(httpStatus===402)return 'insufficient_balance';
 if(httpStatus===429)return 'rate_limited';
 const e=error as {name?:string;message?:string;cause?:{code?:string}}|undefined;
 if(e?.name==='TimeoutError'||signal?.reason?.name==='TimeoutError'||/timed?\s*out|timeout|超时/iu.test(e?.message??''))return 'timeout';
 if(signal?.aborted||e?.name==='AbortError')return 'cancelled';
 if(['ENOTFOUND','EAI_AGAIN'].includes(e?.cause?.code??''))return 'dns';
 if(httpStatus&&httpStatus>=500)return 'provider_error';
 if(e?.name==='SyntaxError')return 'invalid_response';
 return 'request_failed';
}
export function startUsageCall(input: UsageCallInput): {
    id: string;
    finish(result: UsageCallResult): void;
} {
    const id = randomUUID(), target = ledger;
    const settleBudget = reserveUsageBudget(input);
    let finished = false;
    const ctx = context.getStore() ?? {};
    target?.start(id, { ...input, ...ctx, stage: ctx.stage ?? 'unattributed', environment: ctx.environment ?? (process.env.SUMOER_USAGE_ENVIRONMENT === 'acceptance' ? 'acceptance' : 'production') });
    return { id, finish(result) { if (finished)
            return; finished = true; try { settleBudget?.(result); } finally { target?.finish(id, result); } } };
}
