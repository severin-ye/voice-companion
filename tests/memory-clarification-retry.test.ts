import { expect, it, vi } from 'vitest';
import { SumoerMemory } from '../server/memory.js';
import { readLedger } from '../server/memory/evidence.js';

it('repairs its own unsupported commitment once after the user supplies precise content', async () => {
  const states = new Map<string, string>(), cards = new Map<string, any>();
  const store = { getState: (k: string) => states.get(k), setState: (k: string, v: string) => { states.set(k, v); }, claimState: () => true,
    clearState: () => {}, appendMemoryReconciliationLog: () => {} } as any;
  let extraction = 0;
  const exact = '我要保存的是：以后讲历史时，先报起止年份和持续年数。';
  const add = vi.fn(async (memory: string, { metadata }: any) => { cards.set('new', { id: 'new', memory, metadata }); return { results: [{ id: 'new' }] }; });
  const memory = { getAll: async () => ({ results: [...cards.values()] }), search: async () => ({ results: [] }), get: async (id: string) => cards.get(id), add, history: async () => [] } as any;
  const completeChat = vi.fn(async (input: any) => {
    if (input.system.startsWith('你是记忆候选')) return { provider: 'deepseek', text: JSON.stringify({ allow: true, reason: '原话支持回答偏好', category: 'communication_preference' }) };
    if (input.system.includes('做梦')) {
      if (!input.user.includes(exact)) return { provider: 'deepseek', text: '[]' };
      extraction++;
      return { provider: 'deepseek', text: JSON.stringify([{ kind: 'preference', memory: extraction === 1 ? '语音陪伴助手已经承诺讲历史先报年份。' : '用户要求以后讲历史先报起止年份和持续年数。', evidence: [exact], confidence: 'high' }]) };
    }
    throw Error('unexpected model phase');
  });
  const service = new SumoerMemory(store, 'unused', {}, { sourceCompilation:false, memory, completeChat: completeChat as any });
  const first = await service.prepareMemoryTurn({ sessionId: 's', responseId: 'a', userText: '记住这个' });
  const second = await service.prepareMemoryTurn({ sessionId: 's', responseId: 'b', userText: exact,
    turns: [{ role: 'user', content: '记住这个' }, { role: 'assistant', content: first.feedback! }, { role: 'user', content: exact }] });
  expect(second.receipt?.status).toBe('written');
  expect(extraction).toBe(2);
  expect(add).toHaveBeenCalledOnce();
  expect(readLedger(store).records.new.memory).not.toContain('承诺');
  expect(readLedger(store).records.new.sources.some(s => s.quote === exact)).toBe(true);
  expect(JSON.parse(states.get('mem0.turn-write.index.v1')!)).toContain('b');
});

it('a concrete clarification of a memory rule uses the rule write path', async () => {
  const states = new Map<string, string>(), cards = new Map<string, any>();
  const store = { getState: (k: string) => states.get(k), setState: (k: string, v: string) => { states.set(k, v); }, claimState: () => true,
    clearState: () => {}, appendMemoryReconciliationLog: () => {} } as any;
  const original='请记住这个记忆规则';
  const exact='更正：以后不要记录我的详细住址。';
  states.set('mem0.clarification.v1.s',JSON.stringify([{id:'a',original,turns:[{role:'user',content:original}],receipt:{status:'rejected',written:0,existing:0,rejected:1,failed:0,cardIds:[],reasons:[]},question:'具体是哪条记忆规则？'}]));
  const add=vi.fn(async(memory:string,{metadata}:any)=>{cards.set('rule',{id:'rule',memory,metadata});return {results:[{id:'rule'}]};});
  const memory={getAll:async()=>({results:[...cards.values()]}),search:async()=>({results:[]}),get:async(id:string)=>cards.get(id),add,history:async()=>[]} as any;
  const service=new SumoerMemory(store,'unused',{}, {sourceCompilation:false,memory,completeChat:async()=>({provider:'deepseek',text:JSON.stringify([{kind:'rule',title:'住址记忆边界',content:'用户要求以后不要记录他的详细住址。'}])}) as any});
  const result=await service.prepareMemoryTurn({sessionId:'s',responseId:'clarify',userText:exact,turns:[{role:'user',content:original},{role:'assistant',content:'具体是哪条记忆规则？'},{role:'user',content:exact}]});
  expect(result.receipt?.status).toBe('written');
  expect(readLedger(store).records.rule.kind).toBe('rule');
  expect(readLedger(store).records.rule.sources.some(s=>s.quote===exact)).toBe(true);
});
