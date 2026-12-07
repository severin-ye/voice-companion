import { afterEach, expect, it, vi } from 'vitest';
import { completeChat, openChatStream } from '../server/chat.js';
import { chooseProvider } from '../shared/provider.js';
import { buildMem0Config, memoryProvider } from '../server/memory-config.js';
import { deepseekJson, fetchOfficial, searchOfficial, streamDeepseekAnswer } from '../server/deepseek-tools.js';
const call = (name: string, args: object) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = (message: object) => new Response(JSON.stringify({ choices: [{ message }] }), { headers: { 'content-type': 'application/json' } });
afterEach(() => vi.restoreAllMocks());
it.each(['json', 'stream'])('identifies the computer-to-DeepSeek connection timeout in %s requests', async kind => {
    const failure = new TypeError('fetch failed', { cause: Object.assign(new Error('private detail'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(failure);
    const signal = new AbortController().signal;
    const request = kind === 'json'
        ? deepseekJson('https://api.deepseek.com/chat/completions', 'test', {}, signal)
        : streamDeepseekAnswer('https://api.deepseek.com/chat/completions', 'test', {}, signal, vi.fn());
    await expect(request).rejects.toMatchObject({ failure: 'timeout', message: expect.stringMatching(/电脑.*DeepSeek.*超时/) });
    expect(fetch).toHaveBeenCalledTimes(1);
});
it('keeps cancellation distinct from a failed cloud connection', async () => {
    const controller = new AbortController();
    const reason = new DOMException('user stopped', 'AbortError');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { controller.abort(reason); throw reason; });
    await expect(deepseekJson('https://api.deepseek.com/chat/completions', 'test', {}, controller.signal)).rejects.toBe(reason);
});
it('does not expose transport details and recovers on the next explicit request', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error('secret-token@example.invalid'), { code: 'ENOTFOUND' }) })).mockResolvedValue(reply({ content: 'OK' }));
    const run = () => deepseekJson('https://api.deepseek.com/chat/completions', 'test', {}, new AbortController().signal);
    await expect(run()).rejects.toMatchObject({ failure: 'upstream_error', message: '电脑无法解析 DeepSeek 服务地址，请检查电脑网络后重试' });
    await expect(run()).resolves.toMatchObject({ choices: [{ message: { content: 'OK' } }] });
    expect(fetch).toHaveBeenCalledTimes(2);
});
it('never falls back to historical text providers', () => {
    expect(chooseProvider('auto', { deepseek: false, mimo: true, doubao: true })).toBe('demo');
    expect(chooseProvider('mimo', { deepseek: true, mimo: true, doubao: true })).toBe('deepseek');
    expect(memoryProvider({ ARK_API_KEY: 'legacy' })).toBe('deepseek');
    const config = buildMem0Config({ DEEPSEEK_API_KEY: 'ds', ARK_API_KEY: 'ark' }, { embedQuery: async () => [], embedDocuments: async () => [] });
    expect(config.llm.config).toMatchObject({ apiKey: 'ds', model: 'deepseek-flash' });
});
it('completes official Search and Fetch and exposes only actual source URLs', async () => {
    const requests: {
        url: string;
        body: any;
    }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
        const body = JSON.parse(String(options?.body));
        requests.push({ url: String(url), body });
        if (String(url).endsWith('/tools/search'))
            return new Response(JSON.stringify({ results: [{ title: '官方', url: 'https://example.com/release', content: '已发布' }] }));
        if (String(url).endsWith('/tools/fetch'))
            return new Response(JSON.stringify({ title: '发布说明', content: '正文' }));
        const step = requests.filter(r => r.url.endsWith('/chat/completions')).length;
        return reply(step === 1 ? { tool_calls: [call('search_web', { query: '公开发布' })] } : step === 2 ? { tool_calls: [call('read_page', { url: 'https://example.com/release' })] } : { content: '官方已发布。' });
    });
    const events = vi.fn();
    const result = await completeChat({ requested: 'mimo', system: '私人背景不可搜索', user: '查发布', env: { DEEPSEEK_API_KEY: 'ds' }, webSearch: true, onSearchPhase: events });
    expect(result.provider).toBe('deepseek');
    expect(result.search).toMatchObject({ started: true, toolUsage: 1, pageUsage: 1, retrievalProvider: 'deepseek' });
    expect(result.sources).toEqual([{ title: '发布说明', url: 'https://example.com/release' }]);
    expect(requests.find(r => r.url.endsWith('/tools/search'))).toEqual({ url: 'https://api.deepseek.com/v1/tools/search', body: { query: '公开发布', count: 5, need_content: true } });
    expect(requests[0].body).toMatchObject({ model: 'deepseek-flash', thinking: { type: 'disabled' } });
    expect(events).toHaveBeenCalledWith('search_quick', expect.any(String));
    expect(events).toHaveBeenCalledWith('search_complete', expect.any(String));
});
it('disables all public tools for internal requests but retains private memory lookup', async () => {
    const memory = vi.fn().mockResolvedValue({ status: 'ok', data: ['喜欢绿茶'] });
    let step = 0;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
        const body = JSON.parse(String(options?.body));
        expect(body.tools?.map((t: any) => t.function.name)).toEqual(['query_memory']);
        return reply(++step === 1 ? { tool_calls: [call('query_memory', { query: '喜欢的茶', topK: 3 })] } : { content: '喜欢绿茶。' });
    });
    const result = await completeChat({ requested: 'deepseek', system: '背景', user: '我喜欢什么茶', env: { DEEPSEEK_API_KEY: 'ds' }, webSearch: false, agent: { queryMemory: memory } });
    expect(result.text).toContain('绿茶');
    expect(memory).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.sources).toEqual([]);
});
it('missing DeepSeek key never calls legacy endpoints', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    const result = await completeChat({ requested: 'auto', system: '', user: '你好', env: { MIMO_API_KEY: 'old', ARK_API_KEY: 'old', ARK_MODEL: 'old' } });
    expect(result.provider).toBe('demo');
    expect(fetch).not.toHaveBeenCalled();
});
it('propagates cancellation to the active model request', async () => {
    const abort = new AbortController();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => new Promise((_resolve, reject) => { options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true }); abort.abort(); }));
    await expect(completeChat({ requested: 'deepseek', system: '', user: '你好', env: { DEEPSEEK_API_KEY: 'ds' }, signal: abort.signal })).rejects.toThrow();
});
it.each([[401, 'authentication'], [402, 'insufficient_balance'], [429, 'rate_limited'], [500, 'provider_error']] as const)('reports official HTTP %s without inventing success', async (status, failure) => {
    let step = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).includes('/tools/search') ? new Response('private upstream text', { status }) : reply(++step === 1 ? { tool_calls: [call('search_web', { query: '发布' })] } : { content: '我已确认今天发布了。' }));
    const result = await completeChat({ requested: 'deepseek', system: '', user: '查发布', env: { DEEPSEEK_API_KEY: 'test' }, webSearch: true });
    expect(result.search?.failure).toBe(failure);
    expect(result.sources).toEqual([]);
    expect(result.text).not.toContain('已确认今天发布');
    expect(JSON.stringify(result)).not.toContain('private upstream');
});
it('marks an empty successful search as no_sources', async () => {
    let step = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).includes('/tools/search') ? new Response('{"results":[]}') : reply(++step === 1 ? { tool_calls: [call('search_web', { query: '发布' })] } : { content: '已查到' }));
    const result = await completeChat({ requested: 'deepseek', system: '', user: '查发布', env: { DEEPSEEK_API_KEY: 'test' }, webSearch: true });
    expect(result.search?.failure).toBe('no_sources');
    expect(result.text).toContain('没有取得可用来源');
});
it('rejects credentialed fetch URLs and invalid Unicode query lengths before any request', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    await expect(fetchOfficial('test', 'https://secret:password@example.com', new AbortController().signal)).rejects.toThrow();
    await expect(searchOfficial('test', '𠮷'.repeat(129), 5, new AbortController().signal)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
});
it('accepts 128 astral Unicode characters and never sends a model field to Search', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"results":[]}'));
    await searchOfficial('test', '𠮷'.repeat(128), 1, new AbortController().signal);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ query: '𠮷'.repeat(128), count: 1, need_content: true });
});
it('cancels the actual official tool request', async () => {
    const controller = new AbortController();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
        controller.abort(new DOMException('cancelled', 'AbortError'));
    }));
    await expect(searchOfficial('test', '主题', 5, controller.signal)).rejects.toThrow();
    // It may be cancelled while waiting for the shared QPS slot, before fetch starts.
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(1);
});
