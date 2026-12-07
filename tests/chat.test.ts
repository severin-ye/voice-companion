import { afterEach, expect, it, vi } from 'vitest';
import { openChatStream, completeChat } from '../server/chat.js';
afterEach(() => vi.restoreAllMocks());
it('delivers a real answer delta before the upstream stream closes', async () => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({ start(controller) { upstream = controller; } })));
    const stream = await openChatStream({ requested: 'deepseek', system: '', user: '你好', webSearch: false, env: { DEEPSEEK_API_KEY: 'test' } });
    const iterator = stream.deltas[Symbol.asyncIterator]();
    const first = iterator.next();
    // Enough ordinary content clears the existing risk-tail buffer before EOF.
    upstream.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '用户，我今天可以陪您一起读书、品茶和看看窗外的景色。'.repeat(8) } }] }) + '\n\n'));
    expect((await first).value).toContain('用户');
    upstream.enqueue(encoder.encode('data: [DONE]\n\n'));
    upstream.close();
    while (!(await iterator.next()).done) { }
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body).toMatchObject({ stream: true, model: 'deepseek-flash', thinking: { type: 'disabled' } });
});
it('answers local clock without a network request', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    const result = await completeChat({ requested: 'auto', system: '', user: '现在几点？', env: {} });
    expect(result.provider).toBe('local-clock');
    expect(fetch).not.toHaveBeenCalled();
});
it('delivers the accepted tool answer without regenerating its plan, suppresses preambles, and preserves receipts', async () => {
    let modelStep = 0;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
        const body = JSON.parse(String(options?.body));
        if (String(url).endsWith('/tools/search')) {
            return new Response(JSON.stringify({ results: [{ title: '官方发布', url: 'https://example.com/release', content: '已经发布' }] }));
        }
        if (body.stream) {
            expect(body.tools).toBeUndefined();
            return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: '官方已经发布。' } }] }) + '\n\ndata: [DONE]\n\n');
        }
        return new Response(JSON.stringify({ choices: [{ message: ++modelStep === 1 ? {
            content: '我去查一下，稍后告诉你。',
            tool_calls: [{ id: 'search', type: 'function', function: { name: 'search_web', arguments: JSON.stringify({ query: '公开发布' }) } }],
        } : { content: '官方已经发布。' } }] }));
    });
    const stream = await openChatStream({ requested: 'auto', system: '背景', user: '查发布', webSearch: true, env: { DEEPSEEK_API_KEY: 'test' } });
    let text = '';
    for await (const delta of stream.deltas) text += delta;
    expect(text).toBe('官方已经发布。');
    expect(text).not.toContain('稍后');
    expect(stream.metadata.search).toMatchObject({ retrievalProvider: 'deepseek', toolUsage: 1 });
    expect(stream.metadata.sources).toEqual([{ title: '官方发布', url: 'https://example.com/release' }]);
    expect(fetch).toHaveBeenCalledTimes(3);
});
it('cancels an open streaming request without a legacy retry', async () => {
    const controller = new AbortController();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
        return new Response(new ReadableStream({
            start(stream) {
                options?.signal?.addEventListener('abort', () => stream.error(options.signal?.reason), { once: true });
            },
        }));
    });
    const stream = await openChatStream({ requested: 'auto', system: '', user: '你好', webSearch: false, env: { DEEPSEEK_API_KEY: 'test', MIMO_API_KEY: 'unused' }, signal: controller.signal });
    const consume = (async () => { for await (const _delta of stream.deltas) { /* consume */ } })();
    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(consume).rejects.toThrow();
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(1);
});

it('executes text-form tool calls without displaying or speaking their XML', async () => {
    const xml = '<tool_call><function=search_web><parameter=query>公开发布</parameter></function></tool_call>';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
        const body = JSON.parse(String(options?.body));
        if (String(url).endsWith('/tools/search')) return new Response(JSON.stringify({ results: [{ title: '官方', url: 'https://example.com/release', content: '已发布' }] }));
        const hasEvidence = body.messages.some((message: any) => message.role === 'tool');
        const content = hasEvidence ? '已查询实际来源。' : xml;
        return body.stream
            ? new Response('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n')
            : new Response(JSON.stringify({ choices: [{ message: { content } }] }));
    });
    const stream = await openChatStream({ requested: 'deepseek', system: '', user: '查发布', webSearch: true, env: { DEEPSEEK_API_KEY: 'test' } });
    let text = '';
    for await (const delta of stream.deltas) text += delta;
    expect(text).toBe('已查询实际来源。');
    expect(stream.metadata.search?.toolUsage).toBe(1);
});

it('rejects a final SSE answer that unexpectedly begins with a split tool marker', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
        ['<tool_', 'call><function=search_web>' + 'x'.repeat(300)].map(content =>
            'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n'
        ).join('') + 'data: [DONE]\n\n'
    ));
    const stream = await openChatStream({ requested: 'deepseek', system: '', user: '你好', webSearch: false, env: { DEEPSEEK_API_KEY: 'test' } });
    let visible = '';
    await expect((async () => { for await (const delta of stream.deltas) visible += delta; })()).rejects.toThrow('工具标记');
    expect(visible).toBe('');
});
