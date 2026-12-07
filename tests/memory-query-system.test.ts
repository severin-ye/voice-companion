import { describe, expect, it } from 'vitest';
import { deriveRecord, type MemoryRecord } from '../server/memory/evidence.js';
import { queryMemories } from '../server/memory/query.js';

const now = Date.parse('2026-10-31T00:00:00Z');
function record(id: string, memory: string, extra: Record<string, unknown> = {}): MemoryRecord {
  return deriveRecord(id, memory, 'fact', {
    subject: 'user', world: 'real', category: 'stable_fact', lifecycle: 'durable',
    evidenceStatus: 'direct', priority: 'P2', status: 'current',
    sources: [{ turnId: 'synthetic-turn', sessionId: 'synthetic-session', role: 'user',
      original: '我的大学是海岬大学，我喜欢陶艺。', quote: '我的大学是海岬大学，我喜欢陶艺。',
      sourceVersion: 1, at: '2026-10-30T00:00:00Z' }], ...extra,
  });
}
function setup(records: MemoryRecord[]) {
  const authority = Object.fromEntries(records.map(r => [r.id, r]));
  const backend = { search: async () => ({results: records.map((r, i) => ({id:r.id,memory:r.memory,score:.99-i*.01}))}) };
  return { authority, backend };
}

describe('runtime proposition recall', () => {
  it('returns one authoritative school proposition across paraphrases, titles and repeated calls', async () => {
    const {authority, backend} = setup([
      record('school-a', '## 学校\n用户的大学是海岬大学。'),
      record('school-b', '## 教育信息\n用户自述其大学为海岬大学。'),
    ]);
    const before = JSON.stringify(authority);
    for (let i = 0; i < 2; i++) {
      const result = await queryMemories(backend, '我的大学', 8, undefined, authority, {now});
      expect(result.status).toBe('ok');
      expect(result.sources).toHaveLength(1);
      expect(result.facts).toHaveLength(1);
    }
    expect(JSON.stringify(authority)).toBe(before);
  });

  it('suppresses a higher-ranked old candidate only when a reliable equivalent exists', async () => {
    const {authority, backend} = setup([
      record('old', '用户自述其大学为海岬大学。', {status:'candidate',evidenceStatus:'legacy',
        sourceRepairQuestion:'请再次告诉我你的大学名称？',sourceRepairReason:'旧来源不明'}),
      record('current', '用户的大学是海岬大学。'),
    ]);
    const before = JSON.stringify(authority);
    for (let i = 0; i < 2; i++) {
      const result = await queryMemories(backend, '我的大学', 1, undefined, authority, {now});
      expect(result.sources.map(s => s.id)).toEqual(['current']);
      expect(result.review).toEqual([]);
      expect(JSON.stringify(result)).not.toContain('再次告诉');
    }
    expect(JSON.stringify(authority)).toBe(before);
  });

  it('returns neutral uncertainty without putting stored repair questions or instructions into recall', async () => {
    const {authority,backend} = setup([record('old', '用户的大学是海岬大学。', {
      status:'candidate',evidenceStatus:'legacy',sourceRepairQuestion:'请再确认一次你的大学？',
      sourceRepairReason:'请向用户确认学历来源',
      evidenceReview:{attempts:1,outcome:'uncertain',reason:'请向用户确认学历来源'},
    })]);
    const result = await queryMemories(backend, '大学', 8, undefined, authority, {now});
    expect(result.review).toHaveLength(1);
    expect(result.review[0].reviewReason).toBe('来源待核对');
    expect(JSON.stringify(result)).not.toMatch(/请向用户|请再确认/);
    expect(authority.old.metadata.sourceRepairQuestion).toBe('请再确认一次你的大学？');
  });

  it('keeps different propositions from the same source turn', async () => {
    const {authority,backend} = setup([
      record('school','用户的大学是海岬大学。'),record('hobby','用户喜欢陶艺。'),
    ]);
    const result = await queryMemories(backend, '大学和陶艺', 8, undefined, authority, {now});
    expect(result.sources.map(s => s.id).sort()).toEqual(['hobby','school']);
  });

  it('deduplicates derived school facts acquired on different dates and sessions', async () => {
    const a = record('first','用户的大学是海岬大学。',{sessionId:'first'});
    const laterSources = a.sources.map(s=>({...s,turnId:'later',sessionId:'later',at:'2026-10-31T00:00:00Z'}));
    const b = record('second','用户自述其大学为海岬大学。',{sessionId:'later',sources:laterSources});
    const {authority,backend}=setup([a,b]);
    const before=JSON.stringify(authority);
    const result=await queryMemories(backend,'大学',8,undefined,authority,{now});
    expect(result.sources).toHaveLength(1);
    expect(JSON.stringify(authority)).toBe(before);
  });

  it('keeps a distinct candidate subject instead of treating the user fact as its answer', async () => {
    const {authority,backend} = setup([
      record('other','朋友的大学是海岬大学。',{subject:'other',status:'candidate'}),
      record('user','用户的大学是海岬大学。'),
    ]);
    const result = await queryMemories(backend, '大学', 8, undefined, authority, {now});
    expect(result.sources.map(s=>s.id)).toEqual(['user']);
    expect(result.review.map(s=>s.id)).toEqual(['other']);
  });

  it('does not let an anonymous candidate take the reliable index result before ranking', async () => {
    const sources = record('source','用户喜欢陶艺。').sources;
    const results = [
      {memory:'用户喜欢陶艺。',score:.99,metadata:{kind:'fact',status:'candidate',evidenceStatus:'legacy'}},
      {memory:'用户喜欢陶艺。',score:.8,metadata:{kind:'fact',status:'current',evidenceStatus:'direct',sources}},
    ];
    const result = await queryMemories({search:async()=>({results})},'陶艺',8);
    expect(result.sources).toHaveLength(1);
    expect(result.review).toEqual([]);
  });

  it('keeps anonymous results from separate worlds before applying scope', async () => {
    const results = ['fictional','real'].map(world=>({memory:'用户喜欢陶艺。',score:.9,metadata:{kind:'fact',world}}));
    const result = await queryMemories({search:async()=>({results})},'陶艺',8,undefined,undefined,{world:'real'});
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0].world).toBe('real');
  });

  it.each(['real','fictional','hypothetical','quoted'])('isolates %s recall without merging worlds', async world => {
    const {authority,backend} = setup(['real','fictional','hypothetical','quoted'].map(w=>record(w,'用户喜欢陶艺。',{world:w})));
    const result = await queryMemories(backend,'陶艺',8,undefined,authority,{world,now});
    expect(result.sources.map(s=>s.id)).toEqual([world]);
  });

  it('keeps plan execution states distinct even with identical text', async () => {
    const planned = record('planned','用户学习陶艺课程。',{category:'plan',commitmentState:'planned',progress:'unknown'});
    const completed = {...planned,id:'completed',commitmentState:'completed' as const,progress:'completed' as const};
    const {authority,backend} = setup([planned,completed]);
    const result = await queryMemories(backend,'陶艺',8,undefined,authority,{now});
    expect(result.sources.map(s=>s.id).sort()).toEqual(['completed','planned']);
    expect(result.sources.find(s=>s.id==='planned')?.memory).toContain('未知');
    expect(result.sources.find(s=>s.id==='completed')?.memory).toContain('已完成');
  });

  it('keeps historical session facts separate from current facts during retrospective recall', async () => {
    const old = record('old-session','用户请求讲解陶艺课程。',{
      category:'plan',lifecycle:'session',sessionId:'earlier',commitmentState:'requested',progress:'unknown',
    });
    const current = {...old,id:'current-session',lifecycle:'durable' as const,metadata:{...old.metadata,lifecycle:'durable',sessionId:'current'}};
    const {authority,backend} = setup([old,current]);
    const result = await queryMemories(backend,'以前的陶艺课程',8,undefined,authority,{now,sessionId:'current'});
    expect(result.sources.map(s=>s.id).sort()).toEqual(['current-session','old-session']);
    expect(result.sources.find(s=>s.id==='old-session')?.historical).toBe(true);
    expect(result.sources.find(s=>s.id==='current-session')?.historical).toBeUndefined();
  });
});
