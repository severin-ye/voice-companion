import { afterEach, expect, it, vi } from 'vitest';
import { createUsageBudget, withUsageBudget, UsageBudgetError } from '../server/usage-budget.js';
import { startUsageCall, withUsageContext, type UsageCallInput } from '../server/usage.js';
import { deepseekJson } from '../server/deepseek-tools.js';
import { ArkMultimodalEmbeddings } from '../server/ark-embedder.js';

function fixture(limit = 3) {
  const data = new Map<string, string>();
  const store = { getState: (key: string) => data.get(key), setState: (key: string, value: string) => { data.set(key, value); } };
  return { data, store, budget: createUsageBudget(store, 'recovery', limit) };
}
const input: UsageCallInput = { provider: 'deepseek', service: 'chat', model: 'deepseek-flash', endpointHost: 'api.deepseek.com', endpointProtocol: 'https:', endpointPort: '', inputTokenUpperBound: 100, maxTokens: 10, thinking: 'disabled' };
const complete = { status: 'success', measurement: 'provider', usage: { inputTokens: 80, outputTokens: 5, totalTokens: 85 } } as const;
const signal = () => new AbortController().signal;
const body = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'private😀中文' }], max_tokens: 10 };
afterEach(() => vi.unstubAllGlobals());

it('reserves durably before sending and settles idempotently without private bodies', async () => {
  const { budget, data } = fixture();
  vi.stubGlobal('fetch', vi.fn(async () => {
    expect(budget.getStatus().reservedCny).toBeGreaterThan(0);
    expect([...data.values()].join('')).not.toContain('private');
    return Response.json({ usage: { prompt_tokens: 80, completion_tokens: 5, total_tokens: 85 } });
  }));
  await withUsageBudget(budget, () => deepseekJson('https://api.deepseek.com/chat/completions', 'k', body, signal()));
  expect(budget.getStatus()).toMatchObject({ settledCny: .0002, reservedCny: 0, calls: 1 });
  withUsageBudget(budget, () => { const call = startUsageCall(input); call.finish(complete); call.finish(complete); });
  expect(budget.getStatus().settledCny).toBe(.0004);
});

it('parallel reservations cannot oversubscribe the cap', async () => {
  const { budget } = fixture(.0005);
  const outcomes = await withUsageBudget(budget, () => Promise.allSettled(Array.from({ length: 10 }, async () => {
    const call = startUsageCall(input);
    await new Promise<void>(resolve => setTimeout(resolve, 5));
    call.finish(complete);
  })));
  expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
  expect(budget.getStatus()).toMatchObject({ committedCny: .0002, status: 'available', calls: 1 });
});

it.each([
  { model: 'unknown' }, { provider: 'unknown' }, { service: 'search' }, { endpointHost: 'proxy.test' },
  { endpointProtocol: 'http:' }, { endpointPort: '444' }, { maxTokens: undefined }, { maxTokens: Infinity },
  { inputTokenUpperBound: undefined }, { inputTokenUpperBound: NaN }, { thinking: true },
])('fails closed for unsupported call %j before network', patch => {
  const { budget } = fixture();
  const send = vi.fn();
  expect(() => withUsageBudget(budget, () => { startUsageCall({ ...input, ...patch }); send(); })).toThrow(UsageBudgetError);
  expect(send).not.toHaveBeenCalled(); expect(budget.getStatus().blocked).toBe('unverifiable');
});

it('blocks provider entry before fetch when max_tokens/model/host are not verifiable', async () => {
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  for (const [url, request] of [
    ['https://api.deepseek.com/chat/completions', { model: 'deepseek-flash' }],
    ['https://proxy.test/chat/completions', body],
    ['http://api.deepseek.com/chat/completions', body],
  ] as const) {
    const { budget } = fixture();
    await expect(withUsageBudget(budget, () => deepseekJson(url, 'k', request, signal()))).rejects.toMatchObject({ code: 'unverifiable' });
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  { status: 'success', measurement: 'missing' },
  { status: 'error', measurement: 'provider', usage: { inputTokens: 1, outputTokens: 1 } },
  { status: 'success', measurement: 'provider', usage: { inputTokens: 1 } },
  { status: 'success', measurement: 'provider', usage: { inputTokens: 1, outputTokens: -1 } },
  { status: 'success', measurement: 'provider', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 99 } },
  { status: 'success', measurement: 'provider', usage: { inputTokens: 101, outputTokens: 1 } },
])('retains full reserve and blocks unverifiable settlement %j', result => {
  const { budget } = fixture();
  withUsageBudget(budget, () => {
    const call = startUsageCall(input), before = budget.getStatus().reservedCny;
    expect(() => call.finish(result as any)).toThrow(UsageBudgetError);
    expect(budget.getStatus()).toMatchObject({ reservedCny: before, committedCny: before, blocked: 'unverifiable' });
    expect(() => budget.assertAvailable()).toThrow(UsageBudgetError);
  });
});

it('persists settlement and blocks pending or unknown calls after process restart', () => {
  const { store, budget } = fixture();
  withUsageBudget(budget, () => startUsageCall(input).finish(complete));
  const restarted = createUsageBudget(store, 'recovery', 3);
  expect(restarted.getStatus().settledCny).toBe(.0002);
  withUsageBudget(restarted, () => startUsageCall(input));
  const afterCrash = createUsageBudget(store, 'recovery', 3);
  expect(afterCrash.getStatus().reservedCny).toBeGreaterThan(0);
  expect(() => afterCrash.assertUsable()).toThrow(UsageBudgetError);
  expect(() => createUsageBudget(store, 'recovery', 2)).toThrow(UsageBudgetError);
});

it('preserves budget across nested stages and does not leak to ordinary chat', async () => {
  const { budget } = fixture();
  await withUsageBudget(budget, () => withUsageContext({ stage: 'dream' }, async () => {
    await Promise.resolve();
    withUsageContext({ stage: 'embed' }, () => startUsageCall(input).finish(complete));
  }));
  expect(budget.getStatus().calls).toBe(1);
  // Unknown ordinary calls are still allowed and are not charged to recovery.
  const ordinary = startUsageCall({ provider: 'custom', service: 'chat' }); ordinary.finish({ status: 'success' });
  expect(budget.getStatus().calls).toBe(1);
});

it('missing usage on successful HTTP response is retained and prevents next fetch', async () => {
  const { budget } = fixture();
  const fetcher = vi.fn(async () => Response.json({ choices: [] })); vi.stubGlobal('fetch', fetcher);
  await expect(withUsageBudget(budget, () => deepseekJson('https://api.deepseek.com/chat/completions', 'k', body, signal()))).rejects.toMatchObject({ code: 'unverifiable' });
  expect(() => withUsageBudget(budget, () => deepseekJson('https://api.deepseek.com/chat/completions', 'k', body, signal()))).toThrow(UsageBudgetError);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(budget.getStatus().reservedCny).toBeGreaterThan(0);
});

it('embedding retains the full timeout reserve and budgets the existing transport retry', async () => {
  const { budget } = fixture();
  const fetcher = vi.fn(async () => Response.json({ data: { embedding: [1, 2] }, usage: { prompt_tokens: 7, total_tokens: 7 } })); vi.stubGlobal('fetch', fetcher);
  const recovery = vi.fn(async () => Response.json({ data: { embedding: [1, 2] }, usage: { prompt_tokens: 7, total_tokens: 7 } }));
  const embedder = new ArkMultimodalEmbeddings('k', 'doubao-embedding-vision-251215', undefined, recovery);
  await withUsageBudget(budget, () => embedder.embedQuery('private😀中文'));
  expect(budget.getStatus()).toMatchObject({ settledCny: .000005, reservedCny: 0 });
  expect(fetcher.mock.calls[0]).toBeDefined();
  fetcher.mockImplementation(async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); });
  await withUsageBudget(budget, () => embedder.embedQuery('second'));
  expect(recovery).toHaveBeenCalledTimes(1);
  expect(budget.getStatus().committedCny).toBeGreaterThan(.003);
  expect(budget.getStatus().calls).toBe(3);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('corrupted journals and unauthorized caps are refused', () => {
  const { data, store } = fixture();
  data.set('sumoer.usage-budget.v1.recovery', '{broken');
  expect(() => createUsageBudget(store, 'recovery', 3)).toThrow(UsageBudgetError);
  expect(() => createUsageBudget(store, 'other', 3.01)).toThrow(UsageBudgetError);
});

it('refuses an expensive request before fetch while retaining funds for smaller requests', async () => {
  const { store, budget } = fixture(.01);
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  await expect(withUsageBudget(budget, () => deepseekJson('https://api.deepseek.com/chat/completions', 'k', { ...body, max_tokens: 100000 }, signal()))).rejects.toMatchObject({ code: 'exhausted' });
  expect(fetcher).not.toHaveBeenCalled();
  expect(createUsageBudget(store, 'recovery', .01).getStatus()).toMatchObject({ status: 'available', calls: 0, committedCny: 0 });
});

it('does not send if durable reservation write fails', async () => {
  const { store, budget } = fixture();
  const write = store.setState; store.setState = () => { throw new Error('disk unavailable'); };
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  await expect(withUsageBudget(budget, () => deepseekJson('https://api.deepseek.com/chat/completions', 'k', body, signal()))).rejects.toMatchObject({ code: 'unverifiable' });
  expect(fetcher).not.toHaveBeenCalled();
  store.setState = write;
});

it('does not silently discard invalid raw provider totals to settle a response', async () => {
  const { budget } = fixture();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ usage: { prompt_tokens: 80, completion_tokens: 5, total_tokens: -1 } })));
  await expect(withUsageBudget(budget, () => deepseekJson('https://api.deepseek.com/chat/completions', 'k', body, signal()))).rejects.toMatchObject({ code: 'unverifiable' });
  expect(budget.getStatus()).toMatchObject({ settledCny: 0, blocked: 'unverifiable' });
  expect(budget.getStatus().reservedCny).toBeGreaterThan(0);
});


it('a timeout cannot make room for an unbudgeted retry', async()=>{
 const {budget}=fixture(.004); const failure=Object.assign(new Error('timeout'),{name:'TimeoutError'});
 vi.stubGlobal('fetch',vi.fn(async()=>{throw failure;}));const fallback=vi.fn();
 const embedder=new ArkMultimodalEmbeddings('k','doubao-embedding-vision-251215',undefined,fallback);
 await expect(withUsageBudget(budget,()=>embedder.embedQuery('hello'))).rejects.toMatchObject({code:'exhausted'});
 expect(fallback).not.toHaveBeenCalled();expect(budget.getStatus().committedCny).toBeGreaterThan(.003);
});
it('legacy timeout resumption charges its entire reserve without resetting the cap',()=>{
 const {data,store}=fixture();data.set('sumoer.usage-budget.v1.recovery',JSON.stringify({version:1,limit:3000000,blocked:'unverifiable',entries:[{id:'old',reserved:3733,state:'unknown'}]}));
 const budget=createUsageBudget(store,'recovery',3);const proof={id:'usage-timeout',status:'error',errorCode:'timeout',provider:'ark',service:'embedding',model:'doubao-embedding-vision-251215',endpointHost:'ark.cn-beijing.volces.com'};
 expect(()=>budget.resumeLastTimeout([{...proof,errorCode:'invalid_response'}])).toThrow();
 const before=budget.getStatus().committedCny;budget.resumeLastTimeout([proof]);expect(budget.getStatus()).toMatchObject({committedCny:before,settledCny:.003733,limitCny:3,status:'available'});
 expect(()=>budget.resumeLastTimeout([proof])).toThrow();
});

it('after refusing a large request a smaller request still uses the same remaining cap',()=>{
 const {budget}=fixture(.001);expect(()=>withUsageBudget(budget,()=>startUsageCall({...input,maxTokens:10000}))).toThrow(UsageBudgetError);
 withUsageBudget(budget,()=>startUsageCall(input).finish(complete));expect(budget.getStatus()).toMatchObject({committedCny:.0002,limitCny:.001,calls:1});
});
it('legacy exhausted retry preserves all prior charges and rejects another large call',()=>{
 const {data,store}=fixture();data.set('sumoer.usage-budget.v1.recovery',JSON.stringify({version:1,limit:3000000,blocked:'exhausted',entries:[{id:'spent',reserved:1700515,charged:1700515,state:'settled'}]}));
 const budget=createUsageBudget(store,'recovery',3);budget.retryExhausted();expect(budget.getStatus().committedCny).toBe(1.700515);
 expect(()=>withUsageBudget(budget,()=>startUsageCall({...input,maxTokens:300000}))).toThrow(UsageBudgetError);expect(budget.getStatus().committedCny).toBe(1.700515);
});
