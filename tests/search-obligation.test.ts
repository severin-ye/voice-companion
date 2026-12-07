import { afterEach, expect, it, vi } from 'vitest';
import { openChatStream } from '../server/chat.js';
import { streamVoiceReply } from '../server/voice.js';
const reply = (message: object) => new Response(JSON.stringify({ choices: [{ message }] }));
afterEach(() => vi.restoreAllMocks());
it('recovers a semantic search obligation before speaking an unexecuted promise and retains contextual query', async () => {
  const phases: string[] = []; const events: string[] = []; const bodies: any[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init?.body)); bodies.push(body);
    if (String(url).endsWith('/tools/search')) { events.push('search_http'); expect(phases).toEqual(['search_quick']); expect(body.query).toBe('Orion 2030 mission launch date'); return new Response(JSON.stringify({ results: [{ title: 'Source', url: 'https://example.com/date', content: '2030' }] })); }
    if (body.tools?.[0]?.function.name === 'resolve_search_obligation') return reply({ tool_calls: [{ id: 'decision', type: 'function', function: { name: 'resolve_search_obligation', arguments: JSON.stringify({ action: 'search', query: 'Orion 2030 mission launch date' }) } }] });
    if (body.messages.some((m: any) => m.role === 'tool')) { events.push('accepted_candidate'); return reply({ content: 'The launch date is 2030.' }); }
    return reply({ content: 'I will investigate that now.' });
  });
  const stream = await openChatStream({ requested: 'deepseek', system: '', user: 'Find its launch date.', history: [{ role: 'user', content: 'The mission is Orion 2030.' }], webSearch: true, env: { DEEPSEEK_API_KEY: 'stub' }, onSearchPhase: p => { phases.push(p); events.push(p); } });
  const result = await streamVoiceReply({ deltas: stream.deltas, synthesize: async text => { events.push('tts'); expect(text).not.toContain('investigate'); return Buffer.from(text); }, onAudio: () => { events.push('audio'); } });
  const text = result.text;
  expect(text).toBe('The launch date is 2030.'); expect(phases).toEqual(['search_quick', 'search_complete']);
  expect(stream.metadata.search?.toolUsage).toBe(1);
  expect(bodies.some(b => b.stream)).toBe(false);
  expect(bodies).toHaveLength(4); // candidate + semantic decision + Search + accepted answer
  expect(events).toEqual(['search_quick', 'search_http', 'accepted_candidate', 'search_complete', 'tts', 'audio']);
});
it.each(['Tell me a story.', 'Do not search; just explain the term.'])('does not invent a search obligation for %s', async user => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.tools?.[0]?.function.name === 'resolve_search_obligation') return reply({ tool_calls: [{ id: 'decision', type: 'function', function: { name: 'resolve_search_obligation', arguments: '{"action":"answer"}' } }] });
    return reply({ content: 'Here is the explanation.' });
  });
  const stream = await openChatStream({ requested: 'deepseek', system: '', user, webSearch: true, env: { DEEPSEEK_API_KEY: 'stub' } });
  let text = ''; for await (const delta of stream.deltas) text += delta;
  expect(text).toBe('Here is the explanation.'); expect(fetch).toHaveBeenCalledTimes(2); expect(stream.metadata.search).toBeUndefined();
});
it('stops an invalid semantic decision without publishing the promise or retrying', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply({ content: 'I will look it up.' }));
  const phase = vi.fn();
  const stream = await openChatStream({ requested: 'deepseek', system: '', user: 'Look up the mission.', webSearch: true, env: { DEEPSEEK_API_KEY: 'stub' }, onSearchPhase: phase });
  let visible = ''; await expect((async () => { for await (const delta of stream.deltas) visible += delta; })()).rejects.toThrow('有效决策');
  expect(visible).toBe(''); expect(fetch).toHaveBeenCalledTimes(2); expect(phase).not.toHaveBeenCalled();
});
it('accepts an answer decision with an unused query and publishes the same decision schema it validates', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.tools?.[0]?.function.name === 'resolve_search_obligation') {
      const schema = body.tools[0].function.parameters;
      const branches = schema.oneOf || schema.anyOf;
      expect(branches).toHaveLength(2);
      expect(branches.find((branch: any) => branch.properties.action.const === 'search').required).toContain('query');
      expect(body.thinking).toEqual({ type: 'disabled' });
      expect(body.tool_choice.function.name).toBe('resolve_search_obligation');
      return reply({ tool_calls: [{ id: 'decision', type: 'function', function: { name: 'resolve_search_obligation', arguments: '{"action":"answer","query":"unused"}' } }] });
    }
    return reply({ content: 'Here is a story.' });
  });
  const stream = await openChatStream({ requested: 'deepseek', system: '', user: 'Tell me a story.', webSearch: true, env: { DEEPSEEK_API_KEY: 'stub' } });
  let text = ''; for await (const delta of stream.deltas) text += delta;
  expect(text).toBe('Here is a story.');
});
it('rejects a search decision without a query before starting any search or speaking its promise', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    return body.tools?.[0]?.function.name === 'resolve_search_obligation'
      ? reply({ tool_calls: [{ id: 'decision', type: 'function', function: { name: 'resolve_search_obligation', arguments: '{"action":"search"}' } }] })
      : reply({ content: 'I will look it up.' });
  });
  const phase = vi.fn();
  const stream = await openChatStream({ requested: 'deepseek', system: '', user: 'Find its date.', webSearch: true, env: { DEEPSEEK_API_KEY: 'stub' }, onSearchPhase: phase });
  let visible = ''; await expect((async () => { for await (const delta of stream.deltas) visible += delta; })()).rejects.toThrow('无效计划');
  expect(visible).toBe(''); expect(phase).not.toHaveBeenCalled();
});
it.each(['fail', 'cancel'])('ends a recovered search and cue on %s without emitting a promise', async mode => {
  const phases: string[] = []; const controller = new AbortController(); let searchCalls = 0;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith('/tools/search')) {
      searchCalls++; expect(phases).toEqual(['search_quick']);
      if (mode === 'cancel') { controller.abort(new DOMException('Stopped', 'AbortError')); throw controller.signal.reason; }
      return new Response(JSON.stringify({ error: { message: 'no balance' } }), { status: 402 });
    }
    if (body.tools?.[0]?.function.name === 'resolve_search_obligation') return reply({ tool_calls: [{ id: 'd', type: 'function', function: { name: 'resolve_search_obligation', arguments: '{"action":"search","query":"mission launch"}' } }] });
    return reply({ content: body.messages.some((m: any) => m.role === 'tool') ? 'Cannot verify.' : 'I will look it up.' });
  });
  const stream = await openChatStream({ requested: 'deepseek', system: '', user: 'Find launch date.', webSearch: true, env: { DEEPSEEK_API_KEY: 'stub' }, signal: controller.signal, onSearchPhase: p => phases.push(p) });
  let visible = ''; const consume = async () => { for await (const delta of stream.deltas) visible += delta; };
  if (mode === 'cancel') await expect(consume()).rejects.toThrow(); else { await consume(); expect(stream.metadata.search?.failure).toBe('insufficient_balance'); }
  expect(visible).not.toContain('look it up'); expect(searchCalls).toBe(1); expect(phases).toEqual(['search_quick', 'search_complete']); expect(fetch.mock.calls.length).toBeLessThanOrEqual(4);
});
