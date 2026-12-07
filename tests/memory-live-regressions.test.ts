import {expect,it,vi} from 'vitest';
import {shouldConsiderLongTermMemory} from '../server/memory/rules.js';
import {deriveRecord} from '../server/memory/evidence.js';
import {SumoerMemory} from '../server/memory.js';

it('clock answer format is durable even when the topic is transient',()=>{
 expect(shouldConsiderLongTermMemory('请记住，以后我问时间时，你直接说几点几分，不要给我讲一段道理。')).toBe(true);
 expect(shouldConsiderLongTermMemory('现在几点几分？')).toBe(false);
});
it('audited plan state survives a compatible legacy fact kind',()=>{
 expect(deriveRecord('p','用户计划学习木工。','fact',{category:'plan',commitmentState:'planned'}).commitmentState).toBe('planned');
});
it('audited communication category determines the canonical kind and core priority',()=>{
 const r=deriveRecord('c','用户希望回答先说结论。','interaction',{category:'communication_preference',priority:'P0',sources:[{turnId:1,role:'user',quote:'回答请先说结论。',original:'回答请先说结论。',sourceVersion:1}]});
 expect(r.kind).toBe('preference');expect(r.priority).toBe('P0');
});
it('storytelling preferences stay real while explicit fictional settings use their own scope',async()=>{
 const backend={search:vi.fn(async()=>({results:[{id:'preference',memory:'## 听故事的偏好\n\n用户希望讲故事时不要催睡。',metadata:{kind:'preference',world:'real'}},{id:'role',memory:'## 虚构角色\n\n故事里用户是画师。',metadata:{kind:'fact',world:'fictional'}}]}))};
 const results=(await backend.search()).results;
 const records=Object.fromEntries(results.map(item=>[item.id,deriveRecord(item.id,item.memory,'preference',{...item.metadata,sources:[{turnId:item.id,role:'user',quote:item.memory,original:item.memory,sourceVersion:1}]})]));
 const state=JSON.stringify({schemaVersion:2,records,versions:{},migratedIds:[]});
 const service=new SumoerMemory({getState:(key:string)=>key==='sumoer.memory-ledger.v2'?state:undefined} as any,'unused',{}, {memory:backend as any});
 expect((await service.queryMemory('讲故事的偏好')).sources.map(s=>s.id)).toEqual(['preference']);
 expect((await service.queryMemory('虚构故事里的角色设定')).sources.map(s=>s.id)).toEqual(['role']);
});
it('core context uses a text budget instead of silently dropping the ninth short preference',()=>{
 const records=Object.fromEntries(Array.from({length:12},(_,i)=>{
   const id=`core-${i}`,quote=`回答时请遵守第${i}条独立约束。`;
   return [id,deriveRecord(id,quote,'preference',{category:'communication_preference',priority:'P0',sources:[{turnId:i,role:'user',quote,original:quote,sourceVersion:1}]})];
 }));
 const ledger=JSON.stringify({schemaVersion:2,records,versions:{},migratedIds:[]});
 const service=new SumoerMemory({getState:(k:string)=>k==='sumoer.memory-ledger.v2'?ledger:undefined} as any,'unused',{});
 expect(service.getStandingContext().personality.match(/已审核沟通偏好/g)).toHaveLength(12);
});
it('durable P1 communication boundaries apply during ordinary chat without promoting unrelated memories',()=>{
 const make=(id:string,quote:string,extra:Record<string,unknown>={})=>deriveRecord(id,quote,'preference',{category:'communication_preference',priority:'P1',lifecycle:'durable',sources:[{turnId:id,role:'user',quote,original:quote,sourceVersion:1}],...extra});
 const items=[make('style','用户希望聊天时不要反复催睡，由自己决定何时结束。'),make('weak','用户希望反复追问。',{evidenceStatus:'inferred'}),make('past','那次先讲前两章。',{lifecycle:'session'}),make('fact','用户研究陶瓷。',{kind:'fact',category:'stable_fact'}),make('low','用户喜欢绿色。',{priority:'P2'})];
 const state=JSON.stringify({schemaVersion:2,records:Object.fromEntries(items.map(r=>[r.id,r])),versions:{},migratedIds:[]});
 const service=new SumoerMemory({getState:(k:string)=>k==='sumoer.memory-ledger.v2'?state:undefined}as any,'unused',{});
 const context=service.getStandingContext().personality;expect(context).toContain('不要反复催睡');for(const text of ['反复追问','那次先讲','研究陶瓷','喜欢绿色'])expect(context).not.toContain(text);
});
it('the legacy list API exposes canonical superseded records as historical',async()=>{
 const record=deriveRecord('old','## 旧偏好\n\n用户以前喜欢红茶。','preference',{status:'historical'});
 const ledger=JSON.stringify({schemaVersion:2,records:{old:record},versions:{old:[record]},migratedIds:[]});
 const service=new SumoerMemory({getState:(k:string)=>k==='sumoer.memory-ledger.v2'?ledger:undefined} as any,'unused',{}, {memory:{getAll:async()=>({results:[]})} as any});
 expect((await service.list())[0].status).toBe('historical');
});
it('a newly dated concern renews its review window while replaying old evidence does not',()=>{
 const quote='我最近担心考试。';
 const source=(turnId:number,at:string)=>({turnId,role:'user' as const,quote,original:quote,sourceVersion:1,at});
 const old=deriveRecord('w',quote,'fact',{category:'current_concern',lifecycle:'active',sources:[source(1,'2026-10-01T00:00:00Z')]});
 const replay=deriveRecord('w',quote,'fact',old.metadata,old);
 expect(replay.reviewAfter).toBe(old.reviewAfter);
 const current=deriveRecord('w',quote,'fact',{...old.metadata,sources:[source(2,'2026-10-20T00:00:00Z')]},old);
 expect(current.reviewAfter).toBe('2026-10-27T00:00:00.000Z');
});
it('different canonical IDs with identical bodies cannot crowd out another relevant memory',async()=>{
 const backend={search:vi.fn(async()=>({results:[
  {id:'a',memory:'## 旧标题\n\n用户喜欢红茶。',score:1,metadata:{kind:'preference'}},
  {id:'b',memory:'## 另一个旧标题\n\n用户喜欢红茶。',score:.99,metadata:{kind:'preference'}},
  {id:'c',memory:'## 另一偏好\n\n用户也喜欢绿茶。',score:.98,metadata:{kind:'preference'}},
 ]}))};
 const results=(await backend.search()).results;
 const records=Object.fromEntries(results.map(item=>[item.id,deriveRecord(item.id,item.memory,'preference',{...item.metadata,sources:[{turnId:item.id,role:'user',quote:item.memory,original:item.memory,sourceVersion:1}]})]));
 const state=JSON.stringify({schemaVersion:2,records,versions:{},migratedIds:[]});
 const service=new SumoerMemory({getState:(key:string)=>key==='sumoer.memory-ledger.v2'?state:undefined} as any,'unused',{}, {memory:backend as any});
 const result=await service.queryMemory('茶',2);
 expect(result.sources.map(s=>s.id)).toEqual(['a','c']);
});
it('an explicit preference gets one bounded re-extraction after an unsupported commitment',async()=>{
 const quote='请记住，睡前聊天时不要催我睡觉，我会自己决定。';
 const states=new Map<string,string>();
 const store={getState:(k:string)=>states.get(k),setState:(k:string,v:string)=>states.set(k,v),appendMemoryReconciliationLog:vi.fn()};
 const cards=new Map<string,any>();
 const backend={getAll:vi.fn(async()=>({results:[]})),search:vi.fn(async()=>({results:[]})),get:vi.fn(async(id:string)=>cards.get(id)),add:vi.fn(async(memory:string,{metadata}:any)=>{cards.set('safe',{id:'safe',memory,metadata});return{results:[{id:'safe'}]};})};
 let extracts=0;
 const complete=vi.fn(async(input:any)=>({provider:'deepseek',text:input.system.startsWith('你是记忆候选')?JSON.stringify({allow:true,reason:'有明确原话',subject:'user',world:'real',category:'communication_preference',priority:'P0',evidenceStatus:'direct',lifecycle:'durable'}):JSON.stringify([{kind:++extracts===1?'interaction':'preference',memory:extracts===1?'双方已经约定不催睡。':'用户希望睡前聊天时不要催用户睡觉，由用户自己决定。',evidence:[quote],confidence:'high'}])}));
 const memory=new SumoerMemory(store as any,'unused',{}, {sourceCompilation:false,memory:backend as any,completeChat:complete as any});
 const receipt=await memory.rememberTurn(quote,'听到了。',[{id:1,role:'user',content:quote}]);
 expect(receipt.written).toBe(1);expect(extracts).toBe(2);
 expect([...cards.values()][0].memory).not.toContain('约定');
});
