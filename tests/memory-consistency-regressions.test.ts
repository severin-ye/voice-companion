import { describe, expect, it, vi } from 'vitest';
import { SumoerMemory } from '../server/memory.js';
import { LEDGER_KEY, readLedger } from '../server/memory/evidence.js';

function fixture() {
  const state = new Map<string, string>();
  const cards = new Map<string, any>();
  let action = 'merge', finalContent = '用户喜欢红茶与绿茶，并在火星买下了庄园。';
  let failArchive = false;
  let nextId = 0;
  const store: any = {
    getState: (key: string) => state.get(key),
    setState: (key: string, value: string) => {
      if (failArchive && key === LEDGER_KEY && value.includes('"status":"superseded"')) {
        failArchive = false;
        throw new Error('synthetic ledger crash');
      }
      state.set(key, value);
    },
    clearState: (key: string) => state.delete(key),
    appendMemoryReconciliationLog: vi.fn(),
  };
  const backend = {
    get: vi.fn(async (id: string) => cards.get(id)),
    getAll: vi.fn(async () => ({ results: [...cards.values()] })),
    search: vi.fn(async () => ({ results: [...cards.values()] })),
    add: vi.fn(async (memory: string, { metadata }: any) => {
      const id = `m-${nextId++}`;
      cards.set(id, { id, memory, metadata: structuredClone(metadata) });
      return { results: [{ id }] };
    }),
    update: vi.fn(async (id: string, { text, metadata }: any) => {
      const old = cards.get(id);
      cards.set(id, { ...old, memory: text || old.memory, metadata: { ...old.metadata, ...metadata } });
    }),
    delete: vi.fn(async (id: string) => { cards.delete(id); }),
  };
  const complete = vi.fn(async (input: any) => {
    const payload = JSON.parse(input.user);
    return { provider: 'deepseek', text: input.system.includes('记忆整理 Agent')
      ? JSON.stringify({ action, targetId: 'm-0', title: '茶饮偏好', content: finalContent, reason: '合成整理' })
      : JSON.stringify({ allow: !String(payload.candidate?.memory || payload.candidate?.content).includes('火星'), reason: '完整原话审核' }) };
  });
  const service = new SumoerMemory(store, 'unused', {}, { sourceCompilation:false,memory: backend as any, completeChat: complete as any });
  const write = (content: string, quote: string, id: number) => (service as any).reconcileAndWrite(
    { kind: 'preference', title: '茶饮偏好', content },
    { source: 'conversation', sessionId: 'synthetic', evidence: [quote], currentUserText: quote,
      contextTurns: [{ id, role: 'user', content: quote, sessionId: 'synthetic' }] },
  );
  return { service, write, cards, store, state, backend, complete,
    decide: (nextAction: string, content: string) => { action = nextAction; finalContent = content; },
    crashArchive: () => { failArchive = true; } };
}

describe('记忆最终正文与权威记录一致性', () => {
  it('语义去重不能吞掉目标卡里没有的新偏好',async()=>{
    const t=fixture();
    await t.write('用户喜欢红茶。','我喜欢红茶。',1);
    t.complete.mockImplementation(async(input:any)=>{
      const payload=JSON.parse(input.user);
      return {provider:'deepseek',text:input.system.includes('记忆整理 Agent')
        ? JSON.stringify({action:'skip_duplicate',targetId:'m-0',title:'茶饮偏好',content:'用户喜欢红茶。',reason:'错误去重模拟'})
        : JSON.stringify({allow:!(payload.action==='skip_duplicate'&&payload.incomingCandidate?.content.includes('绿茶')),reason:'目标卡未保留新偏好'})};
    });
    expect(await t.write('用户喜欢绿茶。','我喜欢绿茶。',2)).toBe('added');
    expect(Object.values(readLedger(t.store).records)).toHaveLength(2);
  });
  it('合并正文再次审核旧新原话；拒绝虚构新增后保留原卡与有效新候选', async () => {
    const t = fixture();
    await t.write('用户喜欢红茶。', '我喜欢红茶。', 1);
    expect(await t.write('用户喜欢绿茶。', '我喜欢绿茶。', 2)).toBe('added');
    const records = Object.values(readLedger(t.store).records);
    expect(records).toHaveLength(2);
    expect(records.map(record => record.memory).join('\n')).not.toContain('火星');
    expect(records.find(record => record.id === 'm-0')?.memory).toContain('喜欢红茶');
    const finalReview = t.complete.mock.calls.map(([input]) => JSON.parse(input.user))
      .find(payload => String(payload.candidate?.memory).includes('火星'));
    expect(finalReview.contextTurns.map((turn: any) => turn.content)).toEqual(['我喜欢红茶。', '我喜欢绿茶。']);
  });

  it('索引内容缺失仍撤回权威记录并阻止删除内容自动复活', async () => {
    const t = fixture();
    await t.write('用户喜欢红茶。', '我喜欢红茶。', 1);
    t.cards.clear();
    await t.service.delete('m-0');
    expect(readLedger(t.store).records['m-0'].status).toBe('retracted');
    expect((await t.service.queryMemory('红茶')).sources).toHaveLength(0);
    expect(await t.write('用户喜欢红茶。', '我喜欢红茶。', 3)).toBe('rejected');
    expect(readLedger(t.store).versions['m-0'][0].status).toBe('current');
  });

  it('替代正文被拒绝也不丢弃有效新候选或归档旧卡', async () => {
    const t = fixture();
    await t.write('用户喜欢红茶。', '我喜欢红茶。', 1);
    t.decide('supersede', '用户现在喝绿茶，并在火星买下了庄园。');
    expect(await t.write('用户现在只喝绿茶。', '我现在只喝绿茶。', 2)).toBe('added');
    expect(readLedger(t.store).records['m-0'].status).toBe('current');
    expect(readLedger(t.store).records['m-1'].memory).toContain('现在只喝绿茶');
    expect(t.backend.update).not.toHaveBeenCalled();
    expect([...t.state.keys()].some(key => key.startsWith('mem0.card.archive.v2.'))).toBe(false);
  });

  it('最终审核模型放行仍由guard阻止条件丢失', async () => {
    const t = fixture();
    await t.write('用户喜欢红茶。', '我喜欢红茶。', 1);
    t.decide('merge', '用户总希望安静。');
    expect(await t.write('用户只有说困了才希望安静。', '只有我说困了才安静。', 2)).toBe('added');
    expect(readLedger(t.store).records['m-0'].memory).toContain('喜欢红茶');
    expect(readLedger(t.store).records['m-1'].memory).toContain('只有');
    expect(t.backend.update).not.toHaveBeenCalled();
  });

  it('旧legacy无原话时保留原件，不能随新来源升为direct', async () => {
    const t = fixture();
    t.cards.set('m-0', { id: 'm-0', memory: '## 茶饮偏好\n\n用户喜欢红茶。', metadata: { kind: 'preference' } });
    await t.service.upgradeLegacyMemoryRecords();
    // Reserve an independent backend id because the legacy fixture did not call add.
    t.backend.add.mockImplementationOnce(async (memory: string, { metadata }: any) => {
      t.cards.set('new', { id: 'new', memory, metadata });
      return { results: [{ id: 'new' }] };
    });
    t.decide('merge', '用户喜欢红茶与绿茶。');
    expect(await t.write('用户喜欢绿茶。', '我喜欢绿茶。', 2)).toBe('added');
    const ledger = readLedger(t.store);
    expect(ledger.records['m-0'].evidenceStatus).toBe('legacy');
    expect(ledger.versions['m-0']).toHaveLength(1);
    expect(ledger.records.new).toMatchObject({ evidenceStatus: 'direct', sources: [{ quote: '我喜欢绿茶。' }] });
    expect(t.backend.update).not.toHaveBeenCalled();
  });

  it('索引读取真实失败应向调用方报错，不冒充删除完成', async () => {
    const t = fixture();
    await t.write('用户喜欢红茶。', '我喜欢红茶。', 1);
    t.backend.get.mockRejectedValueOnce(new Error('synthetic index offline'));
    await expect(t.service.delete('m-0')).rejects.toThrow('synthetic index offline');
    expect(readLedger(t.store).records['m-0'].status).toBe('current');
    expect(t.backend.delete).not.toHaveBeenCalled();
  });

  it('归档索引后ledger失败可重试同步authority，再清除归档意图', async () => {
    const t = fixture();
    await t.write('用户喜欢红茶。', '我喜欢红茶。', 1);
    t.decide('supersede', '用户现在只喝绿茶。');
    t.crashArchive();
    await expect(t.write('用户现在只喝绿茶。', '我现在只喝绿茶。', 2)).rejects.toThrow('synthetic ledger crash');
    expect(t.cards.get('m-0').metadata.status).toBe('historical');
    expect(readLedger(t.store).records['m-0'].status).toBe('current');
    expect(await t.write('用户现在只喝绿茶。', '我现在只喝绿茶。', 2)).toBe('existing');
    expect(readLedger(t.store).records['m-0'].status).toBe('superseded');
    expect((await t.service.queryMemory('茶')).sources.map(source => source.id)).toEqual(['m-1']);
    expect([...t.state.keys()].filter(key => key.startsWith('mem0.card.archive.v2.'))).toHaveLength(0);
  });

  it('归档失败后人工编辑优先于旧意图，不用旧正文覆盖后来修改', async () => {
    const t = fixture();
    await t.write('用户喜欢红茶。', '我喜欢红茶。', 1);
    t.decide('supersede', '用户现在只喝绿茶。');
    t.crashArchive();
    await expect(t.write('用户现在只喝绿茶。', '我现在只喝绿茶。', 2)).rejects.toThrow('synthetic ledger crash');
    await t.service.updateCard('m-0', { kind: 'preference', title: '人工纠正', content: '用户如今喜欢白茶。' });
    const afterManualEdit = readLedger(t.store).records['m-0'];
    await t.write('用户现在只喝绿茶。', '我现在只喝绿茶。', 2);
    expect(readLedger(t.store).records['m-0'].memory).toContain('白茶');
    expect(readLedger(t.store).records['m-0']).toEqual(afterManualEdit);
    expect([...t.state.keys()].some(key => key.startsWith('mem0.card.archive.v2.'))).toBe(false);
  });
});
