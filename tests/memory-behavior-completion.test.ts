import { describe, expect, it, vi } from 'vitest';
import { deriveRecord, LEDGER_KEY, readLedger, type MemoryRecord } from '../server/memory/evidence.js';
import { queryMemories } from '../server/memory/query.js';
import { annotateMemoryIssues } from '../server/memory/cards.js';
import { SumoerMemory } from '../server/memory.js';
import { buildSystemContext } from '../shared/persona.js';
import { createCapabilities } from '../server/agent/capabilities.js';
import { validateMemoryWrite } from '../server/memory/rules.js';

const source = (quote: string, turnId = 1) => ({ turnId, sessionId: 'synthetic', role: 'user' as const, quote, original: quote, sourceVersion: 1, at: '2026-10-20T00:00:00Z' });
const record = (id: string, text: string, metadata: Record<string, unknown> = {}) => deriveRecord(id, `## 合成记录\n\n${text}`, 'fact', { sources: [source(text)], ...metadata });
const authority = (...records: MemoryRecord[]) => Object.fromEntries(records.map(r => [r.id, r]));

describe('记忆行为闭环', () => {
  it.each(['陶艺课取消了吗？','如果陶艺课取消了会怎样？','陶艺课不要改到周二。','我没有答应这个安排。'])('询问假设或否定不能改变计划状态：%s', quote => {
    const planned = record('p','我计划上陶艺课。',{category:'plan',commitmentState:'planned',sources:[source('我计划上陶艺课。')]});
    const next = deriveRecord('p',planned.memory,'interaction',{...planned.metadata,sources:[source(quote,2)]},planned);
    expect(next).toMatchObject({commitmentState:'planned',progress:'unknown'});
  });
  it('补充感想不抹去既有计划状态，但新一轮计划可重置进度', () => {
    const done = record('p', '陶艺课已上完。', { category:'plan', semanticReviewed:true, commitmentState:'completed', progress:'completed', sources:[source('陶艺课上完了。')] });
    const reflection = deriveRecord('p', done.memory, 'interaction', { ...done.metadata, sources:[source('那堂陶艺课很有收获。',2)] }, done);
    expect(reflection).toMatchObject({commitmentState:'completed',progress:'completed'});
    const next = deriveRecord('p','计划再上一门陶艺课。','interaction',{...done.metadata,commitmentState:'planned',progress:'unknown',sources:[source('我计划再上一门陶艺课。',3)]},done);
    expect(next).toMatchObject({commitmentState:'planned',progress:'unknown'});
  });
  it('补证索引正文漂移时失败封闭，不能覆盖权威记录', async () => {
    const original = record('drift', '用户研究陶瓷。', {evidenceStatus:'inferred',status:'candidate'});
    const state = new Map([[LEDGER_KEY,JSON.stringify({schemaVersion:2,records:authority(original),versions:{},migratedIds:[]})]]);
    const service = new SumoerMemory({getState:(key:string)=>state.get(key),setState:(key:string,value:string)=>state.set(key,value)} as any,'unused',{});
    const update=vi.fn();
    (service as any).memory={get:async()=>({id:'drift',memory:'用户喜欢另一种完全不同的东西。',metadata:{}}),update};
    await expect((service as any).supplementEvidence('drift',{evidenceStatus:'direct',sources:[source('我研究陶瓷。',2)]})).rejects.toThrow('索引正文');
    expect(update).not.toHaveBeenCalled();
    expect(readLedger((service as any).store).records.drift.memory).toBe(original.memory);
  });
  it('P1/P2/P3独立于证据并在同相关度下分档，不注入只有中文共有单字的无关重要记忆', async () => {
    const records = authority(record('low', '用户研究陶瓷烧制。', { priority: 'P3' }), record('normal', '用户研究陶瓷烧制。还有日常记录。', { priority: 'P2' }), record('important', '用户研究陶瓷烧制。还有重要背景。', { priority: 'P1' }), record('unrelated', '用户在海边散步。', { priority: 'P1' }));
    expect(records.low.priority).toBe('P3');
    const result = await queryMemories(undefined, '陶瓷烧制', 8, undefined, records);
    expect(result.sources.map(s => s.id)).toEqual(['important', 'normal', 'low']);
  });
  it('弱证据只进入受限核对通道，原话疑点与完整使用元数据传给工具', async () => {
    const records = authority(...(['legacy', 'inferred', 'conflicted'] as const).map((evidenceStatus, i) => record(evidenceStatus, '用户研究陶瓷。', { evidenceStatus, status: i ? 'current' : 'candidate', priority: 'P1' })));
    const result = await queryMemories(undefined, '陶瓷', 8, undefined, records);
    expect(result.facts).toEqual([]); expect(result.sources).toEqual([]);
    expect(result).toMatchObject({ status: 'ok', review: expect.arrayContaining([expect.objectContaining({ id: 'legacy', allowedUse: 'review_only', category: 'stable_fact', priority: 'P1', evidenceStatus: 'legacy', lifecycle: 'durable', status: 'candidate', turnSources: [expect.objectContaining({ original: '用户研究陶瓷。' })] })]) });
    expect((result as any).review).toHaveLength(3);
  });
  it('索引未知ID不能绕过权威台账，仅作legacy核对材料', async () => {
    const backend = { search: async () => ({ results: [{ id: 'orphan', memory: '用户研究陶瓷。', metadata: { kind: 'fact', evidenceStatus: 'direct', sources: [source('我研究陶瓷。')] }, score: .9 }] }) };
    const result = await queryMemories(backend, '陶瓷', 8, undefined, {});
    expect(result.facts).toEqual([]); expect(result.sources).toEqual([]);
    expect((result as any).review[0]).toMatchObject({ id: 'orphan', evidenceStatus: 'legacy', allowedUse: 'review_only' });
  });
  it('过复核日期的心事仍可核对，撤回/跨世界不会复活', async () => {
    const records = authority(record('old', '用户担心陶瓷考试。', { category: 'current_concern', reviewAfter: '2000-01-01' }), record('gone', '用户研究陶瓷。', { status: 'retracted' }), record('fiction', '用户研究陶瓷。', { world: 'fictional' }));
    const result = await queryMemories(undefined, '陶瓷', 8, undefined, records);
    expect(result.facts).toEqual([]); expect((result as any).review.map((r: any) => r.id)).toEqual(['old']);
    expect(records.old.sources[0].original).toBe('用户担心陶瓷考试。');
  });
  it('计划请求不是承诺，截止日期不是完成，取消和改期有独立进度及原版本', () => {
    const requested = record('p', '用户请求安排陶瓷课程。', { category: 'plan', commitmentState: 'requested', validFrom: '2000-01-01' });
    expect(requested).toMatchObject({ commitmentState: 'requested', progress: 'unknown' });
    const completed = record('bad', '用户完成了陶瓷课程。', { category: 'plan', commitmentState: 'completed', sources: [source('我计划学习陶瓷。')] });
    expect(completed).toMatchObject({ commitmentState: 'planned', progress: 'unknown' });
    const cancelled = deriveRecord('p', '用户取消陶瓷课程。', 'interaction', { ...requested.metadata, sources: [source('陶瓷课程取消了，不去了。', 2)], progress: 'cancelled' }, requested);
    expect(cancelled).toMatchObject({ progress: 'cancelled' });
    expect(requested.memory).toContain('请求安排'); expect(cancelled.sources).toHaveLength(2);
    const done = record('done', '用户完成了陶瓷课程。', { category: 'plan', sources: [source('陶瓷课程已经完成了。')], commitmentState: 'completed' });
    expect(done).toMatchObject({ progress: 'completed' });
  });
  it('计划完整状态在查询中保留，未来生效计划可查且不用当作已经进行', async () => {
    const r = record('p', '用户计划下个月学习陶瓷。', { category: 'plan', commitmentState: 'planned', progress: 'unknown', validFrom: '2099-01-01', eventId: 'ceramics' });
    const result = await queryMemories(undefined, '陶瓷', 8, undefined, authority(r));
    expect(result.sources[0]).toMatchObject({ category: 'plan', priority: 'P2', lifecycle: 'active', commitmentState: 'planned', progress: 'unknown', eventId: 'ceramics', validFrom: '2099-01-01', allowedUse: 'plan_context', version: 0 });
    expect(result.interactions[0]).toContain('未知');
  });
  it('优先级不替弱证据背书，P0仅在有原话且现实沟通偏好时常驻', () => {
    const weak = record('weak', '用户希望回答简短。', { kind: 'preference', category: 'communication_preference', priority: 'P0', evidenceStatus: 'inferred' });
    expect(weak.priority).toBe('P0');
    const state = JSON.stringify({ schemaVersion: 2, records: { weak }, versions: {}, migratedIds: [] });
    expect(new SumoerMemory({ getState: () => state } as any, 'unused', {}).getStandingContext().personality).not.toContain('回答简短');
  });
  it('计划按最新新增原话处理改期和取消，重放旧完成不得覆盖当前终态', () => {
    const old = record('p', '用户完成了陶瓷课程。', { category: 'plan', sources: [source('陶瓷课程已经完成了。')], commitmentState: 'completed' });
    const nextSources = [...old.sources, source('下次陶瓷课程改到下周二。', 2)];
    const next = deriveRecord('p', '陶瓷课程改到下周二。', 'interaction', { ...old.metadata, sources: nextSources, commitmentState: 'planned', progress: 'rescheduled' }, old);
    expect(next).toMatchObject({ progress: 'rescheduled', commitmentState: 'planned' });
    const cancelled = deriveRecord('p', '陶瓷课程取消了。', 'interaction', { ...next.metadata, sources: [...next.sources, source('陶瓷课程取消了。', 3)], progress: 'cancelled' }, next);
    expect(cancelled.progress).toBe('cancelled');
    const replay = deriveRecord('p', cancelled.memory, 'interaction', { ...cancelled.metadata, sources: old.sources }, cancelled);
    expect(replay.progress).toBe('cancelled');
    const archived = deriveRecord('p', cancelled.memory, 'interaction', { ...cancelled.metadata, status: 'historical' }, cancelled);
    expect(archived).toMatchObject({ status: 'superseded', progress: 'superseded' });
  });
  it('自动写入拒绝无完成原话的完成状态，以及新否定原话对正向候选的盲目确认', () => {
    const card = { title: '陶瓷课程', content: '用户完成陶瓷课程。', kind: 'interaction' as const };
    const q = '我计划上陶瓷课程。';
    expect(validateMemoryWrite(card, { source: 'conversation', evidence: [q], contextTurns: [{ role: 'user', content: q }], progress: 'completed' })).toBe(false);
    const negative = '我不研究陶瓷。';
    expect(validateMemoryWrite({ title: '研究', content: '用户研究陶瓷。', kind: 'fact' }, { source: 'conversation', evidence: [negative], contextTurns: [{ role: 'user', content: negative }] })).toBe(false);
  });
  it.each(['我已经回来了。', '陶艺课上完了。', '论文已经提交了。'])('已审核动作完成不局限于“完成了”：%s', quote => {
    const metadata = { category: 'plan', semanticReviewed: true, progress: 'completed', evidence: [quote], sources: [source(quote)], source: 'conversation', contextTurns: [{ role: 'user', content: quote }] };
    const card = { title: '计划结果', content: `用户自述：${quote}`, kind: 'interaction' as const };
    expect(validateMemoryWrite(card, metadata)).toBe(true);
    expect(deriveRecord('done', card.content, card.kind, metadata).progress).toBe('completed');
  });
  it.each(['我还没回来。', '陶艺课还没上完。', '我已经回来了吗？', '论文已经提交了吗？'])('否定或问句不能证明完成：%s', quote => {
    const metadata = { category: 'plan', semanticReviewed: true, progress: 'completed', evidence: [quote], sources: [source(quote)], source: 'conversation', contextTurns: [{ role: 'user', content: quote }] };
    expect(validateMemoryWrite({ title: '计划结果', content: '用户已完成该安排。', kind: 'interaction' }, metadata)).toBe(false);
    expect(deriveRecord('not-done', '用户已完成该安排。', 'interaction', metadata).progress).not.toBe('completed');
  });
  it('长原话和大量重复来源不突破查询来源预算，原话省略显式标注并保留定位和完整台账', async () => {
    const long = '陶瓷工艺背景，'.repeat(1800) + '但是我没有完成陶艺课程。';
    const sources = Array.from({ length: 40 }, (_, i) => source(long, i));
    const r = record('long', '用户研究陶瓷工艺。', { sources, evidence: [long] });
    const result = await queryMemories(undefined, '陶瓷', 8, undefined, authority(r));
    expect(JSON.stringify(result.data).length).toBeLessThan(12000);
    expect(result.sources[0]).toMatchObject({ sourcesTruncated: true, sourceCount: 40, turnSources: expect.arrayContaining([expect.objectContaining({ turnId: 0, original: '', originalOmitted: true, quote: '', quoteOmitted: true })]) });
    expect(r.sources[0].original).toBe(long);
    expect(result.sources[0].memory).not.toContain('完成陶艺课程');
  });
  it('正文相同标题编号不同标重复且保留原件，不跨主体世界或状态误合', () => {
    const one = record('a', '用户研究陶瓷。'); const two = { ...one, id: 'b', memory: '## 主题二\n\n用户研究陶瓷。' };
    const entries = [one, two, { ...two, id: 'c', world: 'fictional' as const }, { ...two, id: 'd', subject: 'other' }, { ...two, id: 'e', status: 'candidate' as const }].map(r => ({ id: r.id, memory: r.memory, record: r }));
    const annotated = annotateMemoryIssues(entries);
    expect(annotated).toHaveLength(5); expect(annotated.filter(r => r.issues?.includes('duplicate')).map(r => r.id)).toEqual(['a']);
  });
  it('文字和语音共有工具透传受限结果，系统解释类别用途和计划进度', async () => {
    const result = await queryMemories(undefined, '陶瓷', 8, undefined, authority(record('weak', '用户研究陶瓷。', { evidenceStatus: 'inferred' })));
    const capabilities = createCapabilities({ env: {}, capabilities: { queryMemory: async () => result }, sources: [], onSearch: () => {}, onPage: () => {} });
    expect(await capabilities.find(c => c.name === 'query_memory')!.execute({ query: '陶瓷', topK: 8 }, new AbortController().signal)).toMatchObject({ data: { review: [expect.objectContaining({ allowedUse: 'review_only' })] } });
    const system = buildSystemContext({ persona: '合成人设', sleepMode: false, memoryQueryMode: 'on-demand' });
    expect(system).toContain('review_only'); expect(system).toContain('日期'); expect(system).toContain('current_concern');
  });
  it('实际工具查询识别续讲意图并保留故事边界，讲故事偏好仍是现实沟通方式', async () => {
    const story = record('story', '陶瓷故事讲到画师进入灯塔。', { category: 'story', world: 'fictional' });
    const preference = record('pref', '用户希望讲故事时不要催睡。', { category: 'communication_preference' });
    const state = JSON.stringify({ schemaVersion: 2, records: authority(story, preference), versions: {}, migratedIds: [] });
    const service = new SumoerMemory({ getState: () => state } as any, 'unused', {});
    const result = await service.queryMemory('继续上次陶瓷故事');
    expect(result.sources).toHaveLength(1); expect(result.sources[0]).toMatchObject({ id: 'story', world: 'fictional', allowedUse: 'story_continuation' });
    expect((await service.queryMemory('讲故事的偏好')).sources.map(s => s.id)).toEqual(['pref']);
  });
});

describe('新原话触发有界补证', () => {
  function fixture(evidenceStatus: 'legacy'|'inferred'|'conflicted' = 'inferred') {
    const old = record('old', '用户研究陶瓷。', { evidenceStatus, status: 'candidate' });
    const state = new Map([[LEDGER_KEY, JSON.stringify({ schemaVersion: 2, records: { old }, versions: { old: [old] }, migratedIds: [] })]]);
    const store = { getState: (k: string) => state.get(k), setState: (k: string, v: string) => state.set(k, v) };
    const cards = new Map([['old', { id: 'old', memory: old.memory, metadata: old.metadata }]]);
    const backend = { get: async (id: string) => cards.get(id), update: async (id: string, input: any) => { const old = cards.get(id)!; cards.set(id, { ...old, metadata: { ...old.metadata, ...input.metadata } }); } };
    const complete = vi.fn(async (input: any) => ({ provider: 'deepseek', text: input.system.startsWith('你是记忆候选') ? JSON.stringify({ allow: true, reason: '新原话明确证实', evidence: ['我长期研究陶瓷。'], category: 'stable_fact', world: 'real', subject: 'user', evidenceStatus: 'direct' }) : '[]' }));
    const service = new SumoerMemory(store as any, 'unused', {}, { sourceCompilation:false,memory: backend as any, completeChat: complete as any });
    return { service, store, complete, state };
  }
  it.each(['legacy', 'inferred', 'conflicted'] as const)('%s遇相关新用户原话才复核，保留原ID版本，一份新证据最多一次', async status => {
    const t = fixture(status); const turns = [{ id: 2, sessionId: 'synthetic', role: 'user' as const, content: '我长期研究陶瓷。' }];
    await t.service.rememberTurn('我长期研究陶瓷。', '听到了。', turns);
    expect(readLedger(t.store).records.old).toMatchObject({ id: 'old', evidenceStatus: 'direct', status: 'current' });
    expect(readLedger(t.store).versions.old).toHaveLength(2);
    await t.service.rememberTurn('我长期研究陶瓷。', '听到了。', turns);
    expect(t.complete.mock.calls.filter(([input]) => input.system.startsWith('你是记忆候选'))).toHaveLength(1);
  });
  it('复核拒绝保留原因水位，不因同一证据重试或矛盾的新原话盲目升级', async () => {
    const t = fixture('conflicted');
    t.complete.mockImplementation(async (input: any) => ({ provider: 'deepseek', text: input.system.startsWith('你是记忆候选') ? JSON.stringify({ allow: false, reason: '新原话否定候选' }) : '[]' }));
    const turns = [{ id: 3, role: 'user' as const, content: '我不研究陶瓷。' }];
    await t.service.rememberTurn(turns[0].content, '', turns); await t.service.rememberTurn(turns[0].content, '', turns);
    expect(t.complete.mock.calls.filter(([input]) => input.system.startsWith('你是记忆候选'))).toHaveLength(1);
    expect(readLedger(t.store).records.old).toMatchObject({ evidenceStatus: 'conflicted', status: 'candidate', metadata: { evidenceReview: { attempts: 1, reason: '新原话否定候选', outcome: 'rejected', watermark: expect.any(String) } } });
  });
  it('新原话复核故障保留失败原因，换成无关原话不重试；同源检索也不自行确认', async () => {
    const t = fixture();
    t.complete.mockImplementation(async (input: any) => { if (input.system.startsWith('你是记忆候选')) throw new Error('synthetic reviewer offline'); return { provider: 'deepseek', text: '[]' }; });
    const turns = [{ id: 4, role: 'user' as const, content: '我长期研究陶瓷。' }];
    await t.service.rememberTurn(turns[0].content, '', turns);
    await t.service.rememberTurn(turns[0].content, '', turns);
    await t.service.rememberTurn('今晚在海边散步。', '', [{ id: 5, role: 'user', content: '今晚在海边散步。' }]);
    await t.service.queryMemory('陶瓷');
    expect(t.complete.mock.calls.filter(([input]) => input.system.startsWith('你是记忆候选'))).toHaveLength(1);
    expect(readLedger(t.store).records.old).toMatchObject({ evidenceStatus: 'inferred', metadata: { evidenceReview: { outcome: 'failed', reason: 'synthetic reviewer offline', attempts: 1 } } });
  });
  it('每份新用户来源整批最多审核三条，重复该来源不会继续遍历整个库', async () => {
    const t = fixture(); const records = authority(...Array.from({ length: 7 }, (_, i) => record(`weak-${i}`, `用户研究陶瓷第${i}种工艺。`, { evidenceStatus: 'inferred', status: 'candidate' })));
    t.state.set(LEDGER_KEY, JSON.stringify({ schemaVersion: 2, records, versions: {}, migratedIds: [] }));
    t.complete.mockImplementation(async (input: any) => ({ provider: 'deepseek', text: input.system.startsWith('你是记忆候选') ? JSON.stringify({ allow: false, reason: '证据只支持主题，没有确认具体工艺' }) : '[]' }));
    const turns = [{ id: 6, role: 'user' as const, content: '我长期研究陶瓷。' }];
    await t.service.rememberTurn(turns[0].content, '', turns); await t.service.rememberTurn(turns[0].content, '', turns);
    expect(t.complete.mock.calls.filter(([input]) => input.system.startsWith('你是记忆候选'))).toHaveLength(3);
    expect(Object.values(readLedger(t.store).records).every(r => r.evidenceStatus === 'inferred')).toBe(true);
  });
});

it('实际保存及query工具串起请求→改期→取消，原ID和前后版本保留，过去日期不自动完成', async () => {
  const state = new Map<string, string>(); const cards = new Map<string, any>(); let sequence = 0;
  const store = { getState: (k: string) => state.get(k), setState: (k: string, v: string) => state.set(k, v), clearState: (k: string) => state.delete(k), appendMemoryReconciliationLog: vi.fn() };
  const backend = {
    get: async (id: string) => cards.get(id), getAll: async () => ({ results: [...cards.values()] }), search: async () => ({ results: [...cards.values()] }),
    add: async (memory: string, { metadata }: any) => { const id = `plan-${sequence++}`; cards.set(id, { id, memory, metadata }); return { results: [{ id }] }; },
    update: async (id: string, input: any) => { const old = cards.get(id); cards.set(id, { ...old, memory: input.text || old.memory, metadata: { ...old.metadata, ...input.metadata } }); },
  };
  const complete = vi.fn(async (input: any) => {
    const payload = JSON.parse(input.user);
    if (input.system.includes('记忆整理 Agent')) return { provider: 'deepseek', text: JSON.stringify({ action: 'merge', targetId: 'plan-0', title: '陶瓷课程', content: payload.candidate.content, reason: '当前原话明确改期或撤销' }) };
    const text = payload.currentUserText as string;
    return { provider: 'deepseek', text: JSON.stringify({ allow: true, reason: '合成用户原话', category: 'plan', world: 'real', subject: 'user', priority: 'P2', lifecycle: 'active', commitmentState: text.includes('请求') ? 'requested' : 'planned', progress: text.includes('取消') ? 'cancelled' : text.includes('改到') ? 'rescheduled' : 'unknown' }) };
  });
  const service = new SumoerMemory(store as any, 'unused', {}, { sourceCompilation:false,memory: backend as any, completeChat: complete as any });
  async function write(content: string, quote: string, turnId: number) {
    return (service as any).reconcileAndWrite({ title: '陶瓷课程', content, kind: 'interaction' }, { source: 'conversation', currentUserText: quote, evidence: [quote], contextTurns: [{ id: turnId, sessionId: 'synthetic', role: 'user', content: quote }], validFrom: '2000-01-01' });
  }
  await write('用户请求安排陶瓷课程。', '我请求你帮我安排陶瓷课程。', 10);
  expect((await service.queryMemory('陶瓷课程')).sources[0]).toMatchObject({ commitmentState: 'requested', progress: 'unknown' });
  await write('用户把陶瓷课程改到下周二。', '陶瓷课程改到下周二。', 11);
  expect((await service.queryMemory('陶瓷课程')).sources[0]).toMatchObject({ id: 'plan-0', progress: 'rescheduled', version: 2 });
  await write('用户取消陶瓷课程，不去了。', '陶瓷课程取消了，不去了。', 12);
  expect((await service.queryMemory('陶瓷课程')).sources[0]).toMatchObject({ id: 'plan-0', progress: 'cancelled', version: 3 });
  const ledger = readLedger(store);
  expect(ledger.versions['plan-0']).toHaveLength(3); expect(ledger.versions['plan-0'][0].memory).toContain('请求安排');
  expect(ledger.records['plan-0'].sources.map(s => s.turnId)).toEqual([10, 11, 12]);
});
