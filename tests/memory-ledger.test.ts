import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SumoerMemory } from '../server/memory.js';
import { ConversationStore } from '../server/store.js';
import { readLedger, dreamSegments, deriveRecord } from '../server/memory/evidence.js';
const cleanup:Array<()=>void>=[];
afterEach(()=>{while(cleanup.length)cleanup.pop()!();});
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'sumoer-evidence-synthetic-'));
 let store=new ConversationStore(join(dir,'test.sqlite'));
 const cards=new Map<string,any>();
 const backend={get:vi.fn(async(id:string)=>cards.get(id)),getAll:vi.fn(async()=>({results:[...cards.values()]})),search:vi.fn(async()=>({results:[...cards.values()]})),
 add:vi.fn(async(memory:string,{metadata}:any)=>{const id=`m-${cards.size}`;cards.set(id,{id,memory,metadata:structuredClone(metadata)});return{results:[{id}]};}),
 update:vi.fn(async(id:string,{text,metadata}:any)=>{const old=cards.get(id);cards.set(id,{...old,memory:text||old.memory,metadata:{...old.metadata,...metadata}});}),
 delete:vi.fn(async(id:string)=>{cards.delete(id);}),history:vi.fn(async()=>[])};
 const complete=vi.fn(async(input:any)=>({provider:'deepseek' as const,text:input.system.startsWith('你是记忆候选')?JSON.stringify({allow:true,reason:'合成审核通过'}):input.system.includes('记忆整理 Agent')?JSON.stringify({action:'merge',targetId:'m-0',title:'茶饮偏好',content:'用户喜欢红茶，也喜欢绿茶。',reason:'补充用户原话'}):'[]'}));
 let service=new SumoerMemory(store,'unused',{}, {sourceCompilation:false,memory:backend as any,completeChat:complete});
 cleanup.push(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return {backend,cards,complete,get store(){return store},get service(){return service},restart(){store.close();store=new ConversationStore(join(dir,'test.sqlite'));service=new SumoerMemory(store,'unused',{}, {sourceCompilation:false,memory:backend as any,completeChat:complete});}};
}
const user=(content:string,id:number)=>({id,role:'user' as const,sessionId:'synthetic',content,createdAt:'2026-10-20T00:00:00Z'});
it('startup reads all 510 stored memories beyond the old 500 cap and remains idempotent',async()=>{
 const t=fixture();const rows=Array.from({length:510},(_,i)=>({id:`legacy-${i}`,memory:`合成旧记忆${i}`,metadata:{kind:'fact'}}));
 t.backend.getAll.mockImplementation(async(options?:any)=>({results:rows.slice(0,options.topK)}));
 expect(await t.service.upgradeLegacyMemoryRecords()).toMatchObject({migrated:510,total:510});
 const before=readLedger(t.store);expect(await t.service.upgradeLegacyMemoryRecords()).toMatchObject({migrated:0,total:510});expect(readLedger(t.store)).toEqual(before);expect(t.complete).not.toHaveBeenCalled();
 expect(t.backend.getAll.mock.calls.map((c:any)=>c[0].topK)).toEqual([500,1000,500,1000]);
});
it('startup still rejects an incomplete full read without writing partial legacy state',async()=>{
 const t=fixture();const before=t.store.getState('sumoer.memory-ledger.v2');
 t.backend.getAll.mockImplementation(async(options?:any)=>({results:Array.from({length:options.topK},(_,i)=>({id:`legacy-${i}`,memory:'合成旧记忆'}))}));
 await expect(t.service.upgradeLegacyMemoryRecords()).rejects.toThrow('读取上限');expect(t.store.getState('sumoer.memory-ledger.v2')).toBe(before);expect(t.complete).not.toHaveBeenCalled();
});
it.each(['dream','live'])('%s修复一轮丢失表达约束的抽取后再写入，重启保留来源与结果',async(mode)=>{
 const t=fixture();const quote='请记住，以后介绍历史时期先说距今多少年前到多少年前及持续多久。';let extracts=0;
 t.complete.mockImplementation(async(input:any)=>({provider:'deepseek',text:input.system.startsWith('你是记忆候选')?JSON.stringify({allow:true,reason:'广义审核放行',category:'communication_preference',priority:'P0'}):JSON.stringify([{kind:'preference',memory:++extracts===1?'用户希望讲历史时先说公元起止年份和持续多久。':'用户希望讲历史时先说距今多少年前到多少年前及持续多久。',evidence:[quote],confidence:'high'}])}));
 const turns=[user(quote,701)];
 const result=mode==='dream'?await t.service.dreamSessionReceipt('synthetic',turns):await t.service.rememberTurn(quote,'收到。',turns);
 expect(result.written).toBe(1);expect(extracts).toBe(2);
 const record=Object.values(readLedger(t.store).records)[0];expect(record.memory).toContain('距今');expect(record.sources[0].turnId).toBe(701);
 t.restart();expect(readLedger(t.store).records[record.id]).toEqual(record);
 if(mode==='dream'){await t.service.dreamSessionReceipt('synthetic',turns);expect(extracts).toBe(2);}
});
it('完整会话抽取遗漏明确保存请求时补抽一次，普通知识问句不强制存储',async()=>{
 const t=fixture();const quote='请记住，以后核实完成再回答我。';let extracts=0;
 t.complete.mockImplementation(async(input:any)=>({provider:'deepseek',text:input.system.startsWith('你是记忆候选')?JSON.stringify({allow:true,reason:'有来源'}):++extracts===1?'[]':JSON.stringify([{kind:'preference',memory:'用户希望以后核实完成再回答。',evidence:[quote],confidence:'high'}])}));
 expect((await t.service.dreamSessionReceipt('synthetic',[user(quote,702)])).written).toBe(1);expect(extracts).toBe(2);
 const other=fixture();expect((await other.service.dreamSessionReceipt('question',[user('瓷器的原料是什么？',703)])).written).toBe(0);expect(other.complete).toHaveBeenCalledOnce();
});
it('一轮多个明确保存点不能用第一点的证据覆盖全部，仍只补抽一次',async()=>{
 const t=fixture();const quote='请记住我喜欢红茶；也请记住以后称呼我为小林。';let extracts=0;
 t.complete.mockImplementation(async(input:any)=>({provider:'deepseek',text:input.system.startsWith('你是记忆候选')?JSON.stringify({allow:true,reason:'有逐字证据'}):input.system.startsWith('你是语音陪伴助手内部')?JSON.stringify({action:'keep_both',title:'称呼偏好',content:'用户希望以后称呼为小林。',reason:'独立主题'}):JSON.stringify(++extracts===1?[{kind:'preference',memory:'用户喜欢红茶。',evidence:['我喜欢红茶'],confidence:'high'}]:[{kind:'preference',memory:'用户喜欢红茶。',evidence:['我喜欢红茶'],confidence:'high'},{kind:'preference',memory:'用户希望以后称呼为小林。',evidence:['以后称呼我为小林'],confidence:'high'}])}));
 const result=await t.service.dreamSessionReceipt('synthetic',[user(quote,704)]);
 expect(extracts).toBe(2);expect(result.written).toBe(2);expect(Object.values(readLedger(t.store).records).some(r=>r.memory.includes('小林'))).toBe(true);
});
it('部分确认不能把旧复合卡的未核实年龄连带升级为direct',async()=>{
 const t=fixture();const original='## 旧资料\n\n用户是海城人，今年二十四岁。';
 t.cards.set('old',{id:'old',memory:original,metadata:{kind:'fact'}});await t.service.upgradeLegacyMemoryRecords();
 const quote='我是海城人。';
 t.complete.mockImplementation(async(input:any)=>({provider:'deepseek',text:input.system.startsWith('你是记忆候选')?JSON.stringify({allow:true,reason:'仅籍贯有来源，其余没有确认',evidence:[quote]}):input.system.startsWith('你是语音陪伴助手内部')?JSON.stringify({action:'keep_both',title:'籍贯',content:'用户是海城人。',reason:'独立核实部分'}):JSON.stringify([{kind:'fact',memory:'用户是海城人。',evidence:[quote],confidence:'high'}])}));
 expect((await t.service.rememberTurn(quote,'收到。',[user(quote,705)])).written).toBe(1);
 const ledger=readLedger(t.store);expect(ledger.records.old.evidenceStatus).toBe('legacy');expect(ledger.records.old.memory).toBe(original);
 expect(Object.values(ledger.records).some(r=>r.id!=='old'&&r.evidenceStatus==='direct'&&r.memory.includes('海城'))).toBe(true);
});
it('跨句完整引文不能因句号或问号拆分而被误报为未保存',async()=>{
 const t=fixture();const quote='先说距今多少年前到多少年前，持续多久？请记住，以后就这样讲。';
 t.complete.mockImplementation(async(input:any)=>({provider:'deepseek',text:input.system.startsWith('你是记忆候选')?JSON.stringify({allow:true,reason:'整段用户要求有原话'}):JSON.stringify([{kind:'preference',memory:'用户希望以后先报距今起止年数和持续多久。',evidence:[quote],confidence:'high'}])}));
 expect(await t.service.dreamSessionReceipt('synthetic',[user(quote,706)])).toMatchObject({status:'written',written:1,rejected:0});
});
async function write(t:ReturnType<typeof fixture>,content:string,quote:string,id:number){return (t.service as any).reconcileAndWrite({kind:'preference',title:'茶饮偏好',content},{source:'conversation',sessionId:'synthetic',evidence:[quote],contextTurns:[user(quote,id)]});}
describe('结构化记忆持久与恢复',()=>{
 it('同义重复补证保留原ID、两个来源与版本，并发幂等且重启不丢',async()=>{
  const t=fixture();await write(t,'用户喜欢红茶。','我喜欢红茶。',1);
  await Promise.all([write(t,'用户喜欢红茶。','我一直喜欢红茶。',2),write(t,'用户喜欢红茶。','我一直喜欢红茶。',2)]);
  const ledger=readLedger(t.store);expect(Object.keys(ledger.records)).toEqual(['m-0']);expect(ledger.records['m-0'].sources.map(s=>s.turnId)).toEqual([1,2]);
  expect(ledger.versions['m-0']).toHaveLength(2);t.restart();expect(readLedger(t.store)).toEqual(ledger);
 });
 it('合并追加新来源而保留旧原话、类别及版本',async()=>{
  const t=fixture();await write(t,'用户喜欢红茶。','我喜欢红茶。',1);await write(t,'用户喜欢绿茶。','我喜欢绿茶。',2);
  const record=readLedger(t.store).records['m-0'];expect(record.sources.map(s=>s.quote)).toEqual(['我喜欢红茶。','我喜欢绿茶。']);expect(record.version).toBe(2);
  expect(record.memory).toContain('绿茶');expect(readLedger(t.store).versions['m-0'][0].memory).not.toContain('绿茶');
 });
 it('已审核核心偏好常驻，撤回后从画像及检索消失、版本历史保留',async()=>{
  const t=fixture();await write(t,'用户希望回答简短且少追问。','请你以后回答简短，少追问。',1);
  expect(t.service.getStandingContext().personality).toContain('少追问');await t.service.delete('m-0');
  expect(t.service.getStandingContext().personality).not.toContain('少追问');expect((await t.service.queryMemory('回答')).sources).toHaveLength(0);
  expect(readLedger(t.store).records['m-0'].status).toBe('retracted');expect(readLedger(t.store).versions['m-0']).toHaveLength(2);
 });
 it('向量索引失去内容仍能从权威记录召回证据',async()=>{
  const t=fixture();await write(t,'用户喜欢红茶。','我喜欢红茶。',1);t.cards.clear();t.restart();
  expect((await t.service.queryMemory('红茶')).sources[0]).toMatchObject({id:'m-0',evidence:['我喜欢红茶。']});
 });
 it('旧卡幂等迁移保留原ID和原始元数据，来源未审核时不注入核心',async()=>{
  const t=fixture();t.cards.set('old',{id:'old',memory:'## 沟通偏好\n\n用户希望回答简短。',metadata:{kind:'preference',evidence:['请你回答简短。']}});
  expect(await t.service.upgradeLegacyMemoryRecords()).toMatchObject({migrated:1,total:1});const ledger=readLedger(t.store);
  expect(ledger.records.old.evidenceStatus).toBe('legacy');expect(t.service.getStandingContext().personality).not.toContain('回答简短');
  expect(await t.service.upgradeLegacyMemoryRecords()).toMatchObject({migrated:0});expect(readLedger(t.store)).toEqual(ledger);
  expect(t.cards.get('old').metadata).not.toHaveProperty('evidenceStatus');
 });
 it('旧来源复审只允许逐字用户引文；审核成功才进核心',async()=>{
  const t=fixture();t.cards.set('old',{id:'old',memory:'## 沟通偏好\n\n用户希望回答简短。',metadata:{kind:'preference'}});await t.service.upgradeLegacyMemoryRecords();
  t.complete.mockResolvedValue({provider:'deepseek',text:JSON.stringify({allow:true,reason:'用户直接要求',evidence:['请你回答简短。']})});
  expect(await t.service.reviewLegacyMemoryRecords({ids:['old'],turns:[user('请你回答简短。',7)]})).toMatchObject({approved:1});
  expect(t.service.getStandingContext().personality).toContain('回答简短');
  expect(await t.service.reviewLegacyMemoryRecords({ids:['old'],turns:[user('请你回答简短。',7)]})).toMatchObject({reviewed:0});
 });
 it('梦境分段完整覆盖原话并保留跨段指代上下文',()=>{
  const turns=Array.from({length:57},(_,i)=>user(`这是第${i}段故事的进度。`,i));const segments=dreamSegments(turns);
  expect(segments.map(s=>[s.start,s.end])).toEqual([[0,24],[24,48],[48,57]]);expect(segments[1].turns[0].id).toBe(20);
  expect(new Set(segments.flatMap(s=>s.turns.map(t=>t.id))).size).toBe(57);
 });
});

it('长梦境超过八条、跨段重复和并发重试不漏记，检查点重启后可恢复',async()=>{
 const t=fixture();t.backend.search.mockResolvedValue({results:[]});
 const turns=Array.from({length:29},(_,i)=>user(`我长期研究第${i+1}种工艺。`,i+1));
 t.complete.mockImplementation(async(input:any)=>{
  if(input.system.startsWith('你是记忆候选')) return {provider:'deepseek',text:JSON.stringify({allow:true,reason:'合成直接陈述'})};
  const quotes=[...input.user.matchAll(/我长期研究第\d+种工艺。/gu)].map((m:any)=>m[0]);
  return {provider:'deepseek',text:JSON.stringify([...new Set(quotes)].map(q=>({kind:'fact',memory:String(q).replace('我','用户'),evidence:[q],confidence:'high'})))};
 });
 const [a,b]=await Promise.all([t.service.dreamSessionReceipt('synthetic',turns),t.service.dreamSessionReceipt('synthetic',turns)]);
 expect(a).toEqual(b);expect(a.failed).toBe(0);expect(Object.keys(readLedger(t.store).records)).toHaveLength(29);
 expect(new Set(Object.values(readLedger(t.store).records).flatMap(r=>r.sources.map(s=>s.turnId))).size).toBe(29);
 const calls=t.complete.mock.calls.length;t.restart();expect(await t.service.dreamSessionReceipt('synthetic',turns)).toEqual(a);expect(t.complete).toHaveBeenCalledTimes(calls);
});
it('旧来源审核引文不来自用户时不能升级已验证',async()=>{
 const t=fixture();t.cards.set('old',{id:'old',memory:'## 沟通偏好\n\n用户希望回答简短。',metadata:{kind:'preference'}});await t.service.upgradeLegacyMemoryRecords();
 t.complete.mockResolvedValue({provider:'deepseek',text:JSON.stringify({allow:true,reason:'错误模拟审核',evidence:['用户没有说过这句话。']})});
 expect(await t.service.reviewLegacyMemoryRecords({ids:['old'],turns:[user('请你回答简短。',7)]})).toMatchObject({unresolved:1,approved:0});
 expect(readLedger(t.store).records.old.evidenceStatus).toBe('legacy');
});

it('模型放行仍不能把问句、临时人格、主语反转或丢失否定写成事实',async()=>{
 const t=fixture();
 for(const [content,quote] of [
  ['用户长期喜欢研究陶瓷。','陶瓷是怎样制作的？'],
  ['用户性格一直焦虑。','今天考试前有点焦虑。'],
  ['用户不关心助手。','你不关心我。'],
  ['用户喜欢大声音乐。','我不喜欢大声音乐。'],
  ['用户总希望安静。','只有我说困了才安静。'],
  ['用户要求记住这件事。','把这个记住。'],
 ]) expect(await write(t,content,quote,1)).toBe('rejected');
 expect(t.backend.add).not.toHaveBeenCalled();
});
it('语义属性实际传入权威记录；角色背景按范围召回并显示标签',async()=>{
 const t=fixture();t.complete.mockResolvedValue({provider:'deepseek',text:JSON.stringify({allow:true,reason:'用户明确角色设定',subject:'assistant',world:'fictional',category:'story',priority:'P1',evidenceStatus:'direct',lifecycle:'durable'})});
 await (t.service as any).reconcileAndWrite({kind:'fact',title:'角色生日',content:'助手的角色生日是二月三日。'}, {source:'conversation',evidence:['你的角色生日是二月三日。'],contextTurns:[user('你的角色生日是二月三日。',8)]});
 const r=readLedger(t.store).records['m-0'];expect(r).toMatchObject({subject:'assistant',world:'fictional',category:'story',priority:'P1',lifecycle:'durable'});
 expect((await t.service.queryMemory('生日',8,undefined,{world:'real'})).sources).toHaveLength(0);
 expect((await t.service.queryMemory('角色设定生日')).sources[0]).toMatchObject({world:'fictional',subject:'assistant'});
 expect((await t.service.queryMemory('角色设定生日')).facts[0]).toContain('范围：fictional');
});
it('旧复审拒绝保留原文版本但从查询和后续合并候选排除',async()=>{
 const t=fixture();t.cards.set('old',{id:'old',memory:'## 喜好\n\n用户喜欢红茶。',metadata:{kind:'preference'}});await t.service.upgradeLegacyMemoryRecords();
 t.complete.mockResolvedValue({provider:'deepseek',text:JSON.stringify({allow:false,reason:'原话只是一次问题'})});
 expect(await t.service.reviewLegacyMemoryRecords({ids:['old'],turns:[user('红茶怎么制作？',3)]})).toMatchObject({rejected:1});
 expect(readLedger(t.store).records.old.status).toBe('candidate');expect(readLedger(t.store).versions.old).toHaveLength(2);
 expect((await t.service.queryMemory('红茶')).sources).toHaveLength(0);expect(t.cards.get('old').memory).toContain('喜欢红茶');
});
it('向量服务报错仍可回读权威记录并明确降级',async()=>{
 const t=fixture();await write(t,'用户喜欢红茶。','我喜欢红茶。',1);t.backend.search.mockRejectedValue(new Error('index offline'));
 const result=await t.service.queryMemory('红茶');expect(result.status).toBe('ok');expect(result.error).toContain('持久记录');expect(result.sources).toHaveLength(1);
});
it('持久意图在索引写入失败后重启可恢复，自动恢复最多一次',async()=>{
 const t=fixture();t.backend.add.mockRejectedValueOnce(new Error('index offline'));
 await expect(write(t,'用户喜欢红茶。','我喜欢红茶。',1)).rejects.toThrow('index offline');t.restart();
 expect(await t.service.resumePendingMemoryMutations()).toEqual({recovered:1,failed:0,exhausted:0});expect(Object.keys(readLedger(t.store).records)).toHaveLength(1);
 expect(await t.service.resumePendingMemoryMutations()).toEqual({recovered:0,failed:0,exhausted:0});
});

it('旧卡审核仅提交指定安全原话和必要命题，不携带历史metadata',async()=>{
 const t=fixture();t.cards.set('old',{id:'old',memory:'## 沟通偏好\n\n用户希望回答简短。',metadata:{kind:'preference',privateUnrelated:'DO_NOT_SEND_SYNTHETIC'}});await t.service.upgradeLegacyMemoryRecords();
 t.complete.mockResolvedValue({provider:'deepseek',text:JSON.stringify({allow:false,reason:'合成审核'})});
 await t.service.reviewLegacyMemoryRecords({ids:['old'],turns:[user('请你回答简短。',9)]});
 const payload=t.complete.mock.calls[0][0].user;expect(payload).not.toContain('DO_NOT_SEND_SYNTHETIC');expect(payload).not.toContain('legacyOriginal');expect(payload).toContain('请你回答简短。');
});

it.each(['requested','planned','confirmed'] as const)('保留已校验的%s计划状态，不因非空字符串变已完成',state=>{
 const record=deriveRecord('plan','用户请求之后安排旅行。','interaction',{commitmentState:state,evidenceStatus:'direct',sources:[]});
 expect(record.commitmentState).toBe(state);
});
