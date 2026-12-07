import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConversationStore } from '../server/store.js';
import { auditDreamCandidates } from '../server/memory/rules.js';
import { readLedger } from '../server/memory/evidence.js';
import { describe, expect, it, vi } from 'vitest';
import { SumoerMemory } from '../server/memory.js';
import { memoryWriteFeedback, memoryWriteReceipt } from '../shared/memory-write.js';
function fixture() {
 const state = new Map<string,string>();
 const store = {getState:(k:string)=>state.get(k),setState:(k:string,v:string)=>state.set(k,v)} as any;
 const service = new SumoerMemory(store,'unused',{});
 return {state,store,service};
}
describe('durable clarification feedback',()=>{
 it('retains concrete question across restart and resolves correction once using original turns',async()=>{
  const {service,store}=fixture();
  vi.spyOn(service,'ensureTurnMemory').mockResolvedValue(memoryWriteReceipt({rejected:1,issues:[{code:'missing_evidence',reason:'没有明确对象',question:'请说清楚要保存什么？'}]}));
  const first=await service.prepareMemoryTurn({sessionId:'s',responseId:'a',userText:'记住这个'});
  expect(first.feedback).toContain('没有明确对象'); expect(first.feedback).toContain('具体指');
  const fresh=new SumoerMemory(store,'unused',{});
  expect((await fresh.prepareMemoryTurn({sessionId:'s',responseId:'b',userText:'不知道',turns:[{role:'assistant',content:first.feedback!}]})).feedback).toContain('具体指');
  const write=vi.spyOn(fresh,'rememberTurn').mockResolvedValue(memoryWriteReceipt({written:1,cardIds:['new']}));
  const input={sessionId:'s',responseId:'c',userText:'更正：我长期研究陶瓷。'};
  expect((await fresh.prepareMemoryTurn(input)).receipt?.status).toBe('written');
  await fresh.prepareMemoryTurn(input); expect(write).toHaveBeenCalledOnce();
  expect(write.mock.calls[0][2]).toEqual(expect.arrayContaining([expect.objectContaining({role:'user',content:'记住这个'})]));
 });
 it('unrelated turns and foreign sessions do not confirm; cancellation is explicit',async()=>{
  const {service}=fixture();
  vi.spyOn(service,'ensureTurnMemory').mockResolvedValue(memoryWriteReceipt({rejected:1,issues:[{code:'missing_evidence',reason:'没有对象',question:'请补充具体内容？'}]}));
  await service.prepareMemoryTurn({sessionId:'s',responseId:'a',userText:'记住这个'});
  const write=vi.spyOn(service,'rememberTurn');
  expect(await service.prepareMemoryTurn({sessionId:'x',responseId:'b',userText:'更正：我研究陶瓷。'})).toEqual({});
  expect(await service.prepareMemoryTurn({sessionId:'s',responseId:'c',userText:'今天吃什么？'})).toEqual({});
  expect(await service.prepareMemoryTurn({sessionId:'s',responseId:'d',userText:'对'})).toEqual({});
  expect(await service.prepareMemoryTurn({sessionId:'s',responseId:'unrelated-negative',userText:'不对',turns:[{role:'assistant',content:'今天是星期三。'}]})).toEqual({});
  await service.prepareMemoryTurn({sessionId:'s',responseId:'e',userText:'取消这条待确认记忆'});
  expect(await service.prepareMemoryTurn({sessionId:'s',responseId:'f',userText:'更正：我研究陶瓷。'})).toEqual({});
  expect(write).not.toHaveBeenCalled();
 });
});

it('actual write closure quotes the earlier user statement, persists sources, and never rewrites old cards',async()=>{
 const root=mkdtempSync(join(tmpdir(),'sumoer-feedback-'));let store=new ConversationStore(join(root,'store.db'));
 const cards=new Map<string,any>([['old',{id:'old',memory:'## 旧资料\n\n用户研究物理。',metadata:{kind:'fact'}}]]);
 const original=JSON.stringify(cards.get('old'));let ready=false;
 const memory={getAll:async()=>({results:[...cards.values()]}),search:async()=>({results:[]}),get:async(id:string)=>cards.get(id),history:async()=>[],add:vi.fn(async(text:string,{metadata}:any)=>{cards.set('new',{id:'new',memory:text,metadata:structuredClone(metadata)});return {results:[{id:'new'}]};}),update:async(id:string,change:any)=>{cards.set(id,{...cards.get(id),memory:change.text || cards.get(id).memory,metadata:change.metadata});},delete:async()=>{}} as any;
 const model=vi.fn(async(input:any)=>({provider:'deepseek',text:input.system.startsWith('你是记忆候选')?JSON.stringify({allow:true,reason:'原话完整确认该偏好'}):input.system.includes('做梦')?JSON.stringify(ready?[{memory:'用户喜欢安静陪伴。',kind:'preference',evidence:['我喜欢安静陪伴。'],confidence:'high'}]:[]):JSON.stringify({action:'add',reason:'独立偏好'})}));
 try {
  const service=new SumoerMemory(store,'unused',{}, {sourceCompilation:false,memory,completeChat:model as any});
  store.appendTurn('s','user','我喜欢安静陪伴。');store.appendTurn('s','user','把刚才那个记住');
  const turns=store.listSessionTurns('s');
  const first=await service.prepareMemoryTurn({sessionId:'s',responseId:'p',userText:'把刚才那个记住',turns});
  expect(first.feedback).toContain('「我喜欢安静陪伴。」');expect(memory.add).not.toHaveBeenCalled();expect(JSON.stringify(cards.get('old'))).toBe(original);
  store.close();store=new ConversationStore(join(root,'store.db'));ready=true;
  const fresh=new SumoerMemory(store,'unused',{}, {sourceCompilation:false,memory,completeChat:model as any});
  expect(await fresh.prepareMemoryTurn({sessionId:'s',responseId:'weather',userText:'明天天气呢',turns:[...turns,{role:'assistant',content:first.feedback!}]})).toEqual({});
  store.appendTurn('s','assistant',first.feedback!);store.appendTurn('s','user','对');
  const request={sessionId:'s',responseId:'yes',userText:'对',turns:store.listSessionTurns('s')};
  const result=await fresh.prepareMemoryTurn(request);expect(result.receipt?.status).toBe('written');await fresh.prepareMemoryTurn(request);expect(memory.add).toHaveBeenCalledOnce();
  const saved=readLedger(store).records.new;expect(saved.sources.map(s=>s.quote)).toEqual(expect.arrayContaining(['我喜欢安静陪伴。','对']));expect(JSON.stringify(cards.get('old'))).toBe(original);
 }finally{store.close();rmSync(root,{recursive:true,force:true});}
});


it('extraction distinguishes empty, invalid response, low confidence and missing source',()=>{
 expect(auditDreamCandidates('[]',[])).toMatchObject({candidates:[],rejected:0});
 expect(()=>auditDreamCandidates('not-json',[])).toThrow();
 expect(auditDreamCandidates(JSON.stringify([{memory:'用户喜欢安静陪伴。',evidence:['我喜欢安静陪伴。'],confidence:'low'}]),['我喜欢安静陪伴。']).issues[0].code).toBe('low_confidence');
 expect(auditDreamCandidates(JSON.stringify([{memory:'用户喜欢安静陪伴。',evidence:[],confidence:'high'}]),[]).issues[0].code).toBe('missing_evidence');
});

it('an explicit answer to the current question clears that pending request',async()=>{
 const {store,state}=fixture();
 const service=new SumoerMemory(store,'unused',{}, {sourceCompilation:false,completeChat:async()=>({provider:'deepseek',text:'{"related":true}'}) as any});
 state.set('mem0.clarification.v1.s',JSON.stringify([{id:'a',original:'记住这个',turns:[{role:'user',content:'记住这个'}],receipt:memoryWriteReceipt({rejected:1}),question:'你希望保存什么？'}]));
 vi.spyOn(service,'ensureTurnMemory').mockResolvedValue(memoryWriteReceipt({written:1}));
 await service.prepareMemoryTurn({sessionId:'s',responseId:'b',userText:'请记住：我研究陶瓷。',turns:[{role:'assistant',content:'你希望保存什么？'}]});
 expect(JSON.parse(state.get('mem0.clarification.v1.s')!)).toEqual([]);
});

it('technical failure has a durable retry entry and can resume the original request without repeating content',async()=>{
 const {store,state,service}=fixture();
 vi.spyOn(service,'ensureTurnMemory').mockResolvedValue(memoryWriteReceipt({rejected:1,issues:[{code:'missing_evidence',reason:'对象不明确',question:'请明确要保存什么？'}]}));
 const first=await service.prepareMemoryTurn({sessionId:'s',responseId:'a',userText:'记住这个'});
 const fresh=new SumoerMemory(store,'unused',{});
 const failed=vi.spyOn(fresh,'rememberTurn').mockResolvedValue(memoryWriteReceipt({failed:1,issues:[{code:'provider_failure',reason:'服务暂时不可用',retryable:true}]}));
 await fresh.prepareMemoryTurn({sessionId:'s',responseId:'b',userText:'更正：我长期研究陶瓷。',turns:[{role:'assistant',content:first.feedback!}]});
 expect(failed).toHaveBeenCalledTimes(2);
 expect(JSON.parse(state.get('mem0.turn-write.index.v1')!)).toContain('b');
 const resumed=new SumoerMemory(store,'unused',{});
 const save=vi.spyOn(resumed,'rememberTurn').mockResolvedValue(memoryWriteReceipt({written:1}));
 const result=await resumed.prepareMemoryTurn({sessionId:'s',responseId:'retry',userText:'再试一次'});
 expect(result.receipt?.status).toBe('written');
 expect(save).toHaveBeenCalledOnce();
 expect(save.mock.calls[0][0]).toBe('更正：我长期研究陶瓷。');
 expect(JSON.parse(state.get('mem0.turn-write.index.v1')!)).toContain('retry');
});


it('failure feedback reports saved counts without inventing service availability or a cause',()=>{
 for(const code of [undefined,'provider_failure','invalid_provider_response']){
  const receipt=memoryWriteReceipt({written:1,existing:2,failed:1,reasons:['SQLITE_READONLY'],
   ...(code?{issues:[{code,reason:'UNTRUSTED_DIAGNOSTIC',retryable:true}]}:{})});
  const feedback=memoryWriteFeedback(receipt);
  expect(feedback).toContain('本次已保存1条、已有2条');
  expect(feedback).toContain('这次记忆保存未完成');
  expect(feedback).toContain('原请求已保留');
  expect(feedback).not.toMatch(/服务|恢复|宕机|SQLITE|UNTRUSTED/);
 }
});
