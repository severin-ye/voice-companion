import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {synthesizeConfiguredSpeech} from '../server/speech-synthesis.js';
import {setUsageLedger, withUsageContext, type UsageLedger} from '../server/usage.js';

const env = {SUMOER_TTS_PROVIDER: 'doubao', DOUBAO_SPEECH_API_KEY: 'test-secret', DOUBAO_TTS_SPEAKER: 'zh_female_xiaohe_uranus_bigtts'};
type Request = {signal: AbortSignal; body: string; send: (pcm: number[]) => void; end: () => void; fail: (error: Error) => void; cancelled: boolean};
const requests: Request[] = [];
const usage = new Map<string, {input: any; result?: any}>();
const flush = () => vi.advanceTimersByTimeAsync(0);
const stream = (signal?: AbortSignal, hedgeFirstChunk = true) => {
  const iterator = synthesizeConfiguredSpeech({env, text: '你好。', voiceContext: '自然轻声', signal, hedgeFirstChunk});
  const next = iterator.next.bind(iterator);
  iterator.next = (...args) => {const pending = next(...args); void pending.catch(() => undefined); return pending;};
  return iterator;
};

beforeEach(() => {
  vi.useFakeTimers();
  setUsageLedger({start(id: string, input: any) {usage.set(id, {input});}, finish(id: string, result: any) {usage.get(id)!.result = result;}} as unknown as UsageLedger);
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
    const signal = init.signal ?? new AbortController().signal;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let terminal = false;
    const request: Request = {
      signal, body: init.body as string, cancelled: false,
      send(pcm) {if (!terminal) controller.enqueue(new TextEncoder().encode(JSON.stringify({code: 0, data: Buffer.from(pcm).toString('base64')})));},
      end() {if (!terminal) {terminal = true; signal.removeEventListener('abort', abort); controller.close();}},
      fail(error) {if (!terminal) {terminal = true; signal.removeEventListener('abort', abort); controller.error(error);}},
    };
    const abort = () => {request.cancelled = true; request.fail(signal.reason);};
    const body = new ReadableStream<Uint8Array>({start(value) {controller = value;}, cancel() {request.cancelled = true; terminal = true; signal.removeEventListener('abort', abort);}});
    signal.addEventListener('abort', abort, {once: true});
    if (signal.aborted) abort();
    requests.push(request);
    return new Response(body, {headers: {'x-request-id': `provider-${requests.length}`}});
  }));
});
afterEach(() => {
  for (const request of requests) request.end();
  requests.length = 0; usage.clear(); setUsageLedger(undefined);
  vi.unstubAllGlobals(); vi.useRealTimers();
});

it('keeps fast primary audio and makes no second request after audio begins', async () => {
  const iterator = stream(); const first = iterator.next(); await flush();
  requests[0].send([1, 0]); expect((await first).value).toEqual(Buffer.from([1, 0]));
  await vi.advanceTimersByTimeAsync(5_000); expect(requests).toHaveLength(1);
  requests[0].send([2, 0]); requests[0].end();
  expect((await iterator.next()).value).toEqual(Buffer.from([2, 0])); expect((await iterator.next()).done).toBe(true);
  expect([...usage.values()][0].result.status).toBe('success');
});

it('starts only one delayed identical request, selects its first PCM and cancels primary', async () => {
  const iterator = stream(); const first = iterator.next(); await flush();
  await vi.advanceTimersByTimeAsync(1_499); expect(requests).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1); expect(requests).toHaveLength(2);
  expect(requests[1].body).toBe(requests[0].body);
  expect(JSON.parse(requests[1].body)).toEqual({req_params: {text: '你好。', context_texts: ['自然轻声'], speaker: 'zh_female_xiaohe_uranus_bigtts', audio_params: {format: 'pcm', sample_rate: 24000}}});
  requests[1].send([7, 0]); expect((await first).value).toEqual(Buffer.from([7, 0])); await flush();
  expect(requests[0].cancelled).toBe(true); expect(requests[1].cancelled).toBe(false);
  await vi.advanceTimersByTimeAsync(10_000); expect(requests).toHaveLength(2);
  requests[0].send([9, 0]); requests[1].send([8, 0]); requests[1].end();
  expect((await iterator.next()).value).toEqual(Buffer.from([8, 0])); expect((await iterator.next()).done).toBe(true);
  expect([...usage.values()].map(x => x.result.status)).toEqual(['cancelled', 'success']);
  expect([...usage.values()][0].result.measurement).toBe('missing');
  expect([...usage.values()][1].result.usage.outputBytes).toBe(4);
});

it('allows primary to win after hedge begins and never mixes secondary PCM', async () => {
  const iterator = stream(); const first = iterator.next(); await vi.advanceTimersByTimeAsync(1_500);
  requests[0].send([3, 0]); expect((await first).value).toEqual(Buffer.from([3, 0])); await flush();
  expect(requests[1].cancelled).toBe(true); requests[1].send([9, 0]); requests[0].end(); expect((await iterator.next()).done).toBe(true);
});

it('does not choose an empty PCM packet or suppress the delayed alternate', async () => {
  const iterator = stream(); const first = iterator.next(); await flush(); requests[0].send([]);
  await vi.advanceTimersByTimeAsync(1_500); expect(requests).toHaveLength(2);
  requests[1].send([4, 0]); expect((await first).value).toEqual(Buffer.from([4, 0])); await iterator.return(undefined);
});

it('keeps an already running alternate when primary fails before PCM', async () => {
  const iterator = stream(); const first = iterator.next(); await vi.advanceTimersByTimeAsync(1_500);
  requests[0].fail(Error('primary failed')); await flush(); requests[1].send([5, 0]);
  expect((await first).value).toEqual(Buffer.from([5, 0])); await iterator.return(undefined);
  expect([...usage.values()].map(x => x.result.status)).toEqual(['error', 'cancelled']);
});

it('keeps primary eligible when the alternate fails before PCM', async () => {
  const iterator = stream(); const first = iterator.next(); await vi.advanceTimersByTimeAsync(1_500);
  requests[1].fail(Error('secondary failed')); await flush(); requests[0].send([6, 0]);
  expect((await first).value).toEqual(Buffer.from([6, 0])); requests[0].end(); expect((await iterator.next()).done).toBe(true);
  expect([...usage.values()].map(x => x.result.status)).toEqual(['success', 'error']);
});

it('chooses one complete stream when both first PCM packets arrive together', async () => {
  const iterator = stream(); const first = iterator.next(); await vi.advanceTimersByTimeAsync(1_500);
  requests[0].send([1, 0]); requests[1].send([9, 0]);
  expect((await first).value).toEqual(Buffer.from([1, 0])); await flush();
  expect(requests[1].cancelled).toBe(true); requests[0].send([2, 0]); requests[0].end();
  expect((await iterator.next()).value).toEqual(Buffer.from([2, 0])); expect((await iterator.next()).done).toBe(true);
  // Bytes already received by the losing provider attempt remain measured, not erased.
  expect([...usage.values()][1].result).toMatchObject({status: 'cancelled', usage: {outputBytes: 2}, measurement: 'local'});
});

it('propagates an early primary error without turning hedging into an error retry', async () => {
  const iterator = stream(); const first = iterator.next(); const failure = expect(first).rejects.toThrow('early failure');
  await flush(); requests[0].fail(Error('early failure')); await failure;
  await vi.advanceTimersByTimeAsync(5_000); expect(requests).toHaveLength(1);
});

it('reports both failing attempts without a third request or unhandled rejection', async () => {
  const iterator = stream(); const first = iterator.next();
  await vi.advanceTimersByTimeAsync(1_500); expect(requests).toHaveLength(2);
  const failure = expect(first).rejects.toThrow('secondary failed');
  requests[0].fail(Error('primary failed')); await flush();
  requests[1].fail(Error('secondary failed')); await failure;
  await vi.advanceTimersByTimeAsync(10_000); expect(requests).toHaveLength(2);
  expect([...usage.values()].map(x => x.result.status)).toEqual(['error', 'error']);
});

it('never replays a winning stream after a later provider error', async () => {
  const iterator = stream(); const first = iterator.next(); await flush(); requests[0].send([1, 0]); await first;
  const next = iterator.next(); const failure = expect(next).rejects.toThrow('late failure'); requests[0].fail(Error('late failure')); await failure;
  await vi.advanceTimersByTimeAsync(5_000); expect(requests).toHaveLength(1);
});

it('propagates a hedged winner failure without restarting the cancelled stream', async () => {
  const iterator = stream(); const first = iterator.next(); await vi.advanceTimersByTimeAsync(1_500);
  requests[1].send([7, 0]); expect((await first).value).toEqual(Buffer.from([7, 0]));
  const next = iterator.next(); const failure = expect(next).rejects.toThrow('winner failed'); requests[1].fail(Error('winner failed')); await failure;
  await vi.advanceTimersByTimeAsync(5_000); expect(requests).toHaveLength(2); expect(requests[0].cancelled).toBe(true);
});

it('does not create requests or usage records for an already aborted parent', async () => {
  await expect(stream(AbortSignal.abort()).next()).rejects.toMatchObject({name: 'AbortError'});
  await vi.advanceTimersByTimeAsync(5_000); expect(requests).toHaveLength(0); expect(usage.size).toBe(0);
});

it('aborts both pending attempts and clears the timer when parent cancels', async () => {
  const parent = new AbortController(); const iterator = stream(parent.signal); const first = iterator.next();
  const failure = expect(first).rejects.toMatchObject({name: 'AbortError'});
  await vi.advanceTimersByTimeAsync(1_500); parent.abort(); await failure; await flush();
  expect(requests.map(x => x.cancelled)).toEqual([true, true]);
  expect([...usage.values()].every(x => x.result?.status === 'cancelled')).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels before hedge delay without ever starting the alternate', async () => {
  const parent = new AbortController(); const iterator = stream(parent.signal); const first = iterator.next();
  const failure = expect(first).rejects.toMatchObject({name: 'AbortError'});
  await vi.advanceTimersByTimeAsync(1_000); parent.abort(); await failure;
  await vi.advanceTimersByTimeAsync(5_000); expect(requests).toHaveLength(1); expect(requests[0].cancelled).toBe(true); expect(vi.getTimerCount()).toBe(0);
});

it('cancels the winner while consumer is paused under backpressure', async () => {
  const parent = new AbortController(); const iterator = stream(parent.signal); const first = iterator.next(); await flush();
  requests[0].send([1, 0]); await first; parent.abort(); await flush();
  expect(requests[0].cancelled).toBe(true);
  expect([...usage.values()][0].result?.status).toBe('cancelled');
  await expect(iterator.next()).rejects.toMatchObject({name: 'AbortError'}); expect(vi.getTimerCount()).toBe(0);
});

it('consumer return cancels a pending first read without waiting for provider audio', async () => {
  const iterator = stream(); const first = iterator.next(); const failure = expect(first).rejects.toMatchObject({name: 'AbortError'});
  await flush(); const returned = iterator.return(undefined); await failure; expect((await returned).done).toBe(true);
  expect(requests[0].cancelled).toBe(true); expect(vi.getTimerCount()).toBe(0);
});

it('consumer return after first PCM cancels winner and finalizes its usage', async () => {
  const iterator = stream(); const first = iterator.next(); await flush(); requests[0].send([1, 0]); await first;
  expect((await iterator.return(undefined)).done).toBe(true);
  expect(requests[0].cancelled).toBe(true); expect([...usage.values()][0].result).toMatchObject({status: 'cancelled', usage: {outputBytes: 2}});
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves independent ledger IDs and shared response attribution for both attempts', async () => {
  const iterator = stream(); const context = {stage: 'tts.reply', responseId: 'r-1', traceId: 'r-1', trigger: 'conversation'};
  const first = withUsageContext(context, () => iterator.next()); await vi.advanceTimersByTimeAsync(1_500);
  requests[1].send([1, 0]); await first; requests[1].end();
  await withUsageContext(context, () => iterator.next());
  expect(usage.size).toBe(2);
  for (const event of usage.values()) expect(event.input).toMatchObject({...context, provider: 'doubao', voice: 'zh_female_xiaohe_uranus_bigtts', model: 'seed-tts-2.0'});
  expect([...usage.values()].map(x => x.result.requestId)).toEqual(['provider-1', 'provider-2']);
});

it('leaves non realtime synthesis with one request and original cancellation semantics', async () => {
  const iterator = stream(undefined, false); const first = iterator.next(); await vi.advanceTimersByTimeAsync(5_000);
  expect(requests).toHaveLength(1); requests[0].send([1, 0]); await first; requests[0].end(); await iterator.next();
});
