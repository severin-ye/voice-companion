import { expect, it, vi } from 'vitest';
import { MemoryConsolidationRunner } from '../server/memory/consolidation.js';
import type { MemoryRecord } from '../server/memory/evidence.js';

const record=(id:string, memory=`独立事项${id}`):MemoryRecord=>({id,memory,kind:'fact',subject:'user',world:'real',category:'stable_fact',priority:'P2',evidenceStatus:'direct',lifecycle:'durable',status:'current',sources:[{turnId:id,role:'user',quote:memory,original:memory,sourceVersion:1}],version:1,recordedAt:'2020-01-01T00:00:00Z',metadata:{}});
function fixture(records:MemoryRecord[]) {
 const state=new Map<string,string>(); let policy='p1',busy=false;
 const review=vi.fn(async (_records:MemoryRecord[])=>({kind:'unchanged' as const}));
 const apply=vi.fn(async (_planId:string):Promise<unknown>=>({appliedRecordIds:['a']}));
 const deps={store:{getState:(key:string)=>state.get(key),setState:(key:string,value:string)=>{state.set(key,value);}},records:()=>records,policyRevision:()=>policy,busy:()=>busy,review,apply};
 return {records,deps,review,apply,state,runner:()=>new MemoryConsolidationRunner(deps),policy:(p:string)=>{policy=p;},busy:(b:boolean)=>{busy=b;}};
}
it('held old records do not prevent newly arrived IDs from entering a subsequent fixed generation',async()=>{
 const f=fixture([record('a','AAAA')]);f.review.mockImplementation(async(rs)=>rs.some(r=>r.id==='a')?{kind:'needs_confirmation',questions:['请确认原事项']} as any:{kind:'unchanged'});
 const runner=f.runner();await runner.runBatch();expect(runner.status().heldRecords).toBe(1);f.records.push(record('b','ZZZZ'));
 await runner.runBatch();expect(f.review.mock.calls.flatMap(c=>c[0]).some(r=>r.id==='b')).toBe(true);expect(runner.status().heldRecords).toBe(1);expect(runner.status().state).not.toBe('completed');
});
it('freezes generation membership, clones review inputs and reviews old singletons beyond eight',async()=>{
 const f=fixture(Array.from({length:19},(_,i)=>record(String(i),`事项${String.fromCharCode(65+i).repeat(5)}`)));const r=f.runner();
 await r.runBatch({maxGroups:1,maxRecords:1});f.records.push(record('new'));
 for(let i=0;i<30&&r.status().state!=='completed';i++)await r.runBatch({maxGroups:2,maxRecords:2});
 expect(r.status().totalRecords).toBe(19);expect(r.status().deepReviewedRecords).toBe(19);expect(r.status().state).toBe('completed');
 expect(f.review.mock.calls.flatMap(c=>c[0]).some(x=>x.id==='new')).toBe(false);
 expect(f.review.mock.calls[0][0][0]).not.toBe(f.records[0]);
});
it('bounds overflow to twelve without losing old records and connects repeated candidates across batches',async()=>{
 const f=fixture(Array.from({length:29},(_,i)=>record(String(i),'用户喜欢安静地阅读中文资料。')));const r=f.runner();
 for(let i=0;i<10;i++){await r.runBatch({maxGroups:1,maxRecords:12});if(r.status().state==='completed')break;}
 expect(r.status().deepReviewedRecords).toBe(29);expect(r.status().pendingRecords).toBe(0);
 expect(f.review.mock.calls.every(c=>c[0].length<=12)).toBe(true);
 expect(f.review.mock.calls[1][0].some(x=>f.review.mock.calls[0][0].some(y=>y.id===x.id))).toBe(true);
});
it('unions normalized, Chinese lexical and semantic candidates while respecting scope boundaries',async()=>{
 const f=fixture([record('a','喜欢，读书！'),record('b','喜欢读书'),record('c','阅读中文材料让我开心'),record('d','完全不同的表达'),{...record('e','喜欢读书'),subject:'other'},{...record('f','喜欢读书'),world:'fictional'}]);
 Object.assign(f.deps,{related:async(r:MemoryRecord)=>r.id==='a'?['c','d','e','f']:[]});
 await f.runner().runBatch({maxGroups:1,maxRecords:12});
 expect(f.review.mock.calls[0][0].map(r=>r.id).sort()).toEqual(['a','b','c','d']);
});
it('pauses immediately while busy and between model review and authority apply',async()=>{
 const f=fixture([record('a')]);const r=f.runner();f.busy(true);await r.runBatch();expect(f.review).not.toHaveBeenCalled();expect(r.status().state).toBe('paused');
 f.busy(false);f.review.mockImplementationOnce(async()=>{f.busy(true);return {kind:'prepared',planId:'p'} as any;});
 await r.runBatch();expect(f.apply).not.toHaveBeenCalled();f.busy(false);await f.runner().runBatch();expect(f.apply).toHaveBeenCalledWith('p');expect(f.review).toHaveBeenCalledTimes(1);
});
it('checks withdrawn/historical integrity without reviewing or reviving them',async()=>{
 const f=fixture([{...record('a'),status:'retracted'},{...record('b'),status:'superseded'},record('c')]);const s=await f.runner().runBatch();
 expect(s.integrityCheckedRecords).toBe(2);expect(s.deepReviewedRecords).toBe(1);expect(f.review.mock.calls.flatMap(c=>c[0]).map(r=>r.id)).toEqual(['c']);expect(f.apply).not.toHaveBeenCalled();
});
it('memory processing rules remain protected without triggering a policy-changing source rewrite',async()=>{
 const f=fixture([{...record('rule'),kind:'rule',category:'rule'}]);const s=await f.runner().runBatch();expect(f.review).not.toHaveBeenCalled();expect(s.eligibleRecords).toBe(0);expect(s.integrityCheckedRecords).toBe(1);expect(s.state).toBe('completed');expect(f.records[0].version).toBe(1);
});
it('persists apply failure, continues other groups and resumes the same plan after restart',async()=>{
 const f=fixture([record('a','AAAAA'),record('b','ZZZZZ')]);f.review.mockImplementation(async()=>({kind:'prepared',planId:'same'}) as any);f.apply.mockRejectedValueOnce(new Error('projection offline'));
 const r=f.runner();await r.runBatch({maxGroups:2});expect(r.status().errorGroups).toBe(1);expect(r.status().items.some(x=>x.error?.includes('projection offline'))).toBe(true);expect(f.review).toHaveBeenCalledTimes(2);
 const s=await f.runner().runBatch();expect(s.errorGroups).toBe(0);expect(s.state).toBe('completed');expect(f.review).toHaveBeenCalledTimes(2);expect(f.apply.mock.calls.map(x=>x[0])).toEqual(['same','same','same']);
});
it('does not let a repeatedly failing hot group starve old pending records',async()=>{
 const f=fixture(Array.from({length:16},(_,i)=>record(String(i),String.fromCharCode(65+i).repeat(5))));f.review.mockImplementation(async(rs)=>{if(rs[0].id==='0')throw new Error('unavailable');return {kind:'unchanged'};});const r=f.runner();
 for(let i=0;i<18;i++)await r.runBatch({maxGroups:1,maxRecords:1});
 expect(r.status().deepReviewedRecords).toBe(15);expect(r.status().errorRecords).toBe(1);expect(r.status().state).not.toBe('completed');
});
it('invalidates sources even without a version bump and never applies a stale plan',async()=>{
 const f=fixture([record('a')]);f.review.mockImplementationOnce(async()=>{f.records[0].sources[0].sourceVersion=2;return {kind:'prepared',planId:'stale'} as any;});const r=f.runner();
 await r.runBatch();expect(f.apply).not.toHaveBeenCalled();expect(r.status().state).not.toBe('completed');await r.runBatch();expect(f.review).toHaveBeenCalledTimes(2);
});
it('policy changes invalidate review caches and prepared plans without extending membership',async()=>{
 const f=fixture([record('a'),record('b','ZZZZZ')]);const r=f.runner();await r.runBatch({maxGroups:1,maxRecords:1});f.policy('p2');await r.runBatch({maxGroups:10});
 expect(r.status().policyRevision).toBe('p2');expect(r.status().deepReviewedRecords).toBe(2);expect(f.review.mock.calls.filter(x=>x[0].some(y=>y.id==='a'))).toHaveLength(2);
});
it('reports actual projection results separately and retains explicit holds',async()=>{
 const f=fixture([record('a','AAAAA'),record('b','ZZZZZ')]);f.review.mockImplementation(async(rs)=>rs[0].id==='a'?{kind:'prepared',planId:'p'} as any:{kind:'needs_confirmation',reason:'需核对主体',questions:['是谁？']} as any);f.apply.mockResolvedValue({appliedRecordIds:['a'],projection:{pending:2,errors:1}});
 const s=await f.runner().runBatch();expect(s.appliedRecords).toBe(1);expect(s.heldRecords).toBe(1);expect(s.projectionPending).toBe(2);expect(s.projectionErrors).toBe(1);expect(s.items.find(x=>x.state==='held')?.questions).toEqual(['是谁？']);
});
it('empty input is enumerated but never reported as deep reviewed',async()=>{
 const f=fixture([]);const s=await f.runner().runBatch();expect(s.totalRecords).toBe(0);expect(s.deepReviewedRecords).toBe(0);expect(f.review).not.toHaveBeenCalled();
});
it('counts historical eligibility before processing and checks broken historical sources without review',async()=>{
 const bad={...record('bad'),status:'retracted' as const,sources:[{...record('x').sources[0],quote:'不在原文内'}]};
 const f=fixture([record('a'),bad]);const r=f.runner();await r.runBatch({maxGroups:0});expect(r.status().eligibleRecords).toBe(1);
 await r.runBatch();expect(r.status().errorRecords).toBe(1);expect(r.status().deepReviewedRecords).toBe(1);expect(r.status().state).not.toBe('completed');expect(f.review.mock.calls.flatMap(c=>c[0]).map(r=>r.id)).toEqual(['a']);
});
it('keeps a partial authority receipt and precise record IDs separate from held targets and projection recovery',async()=>{
 const f=fixture([record('a','共同读书偏好'),record('b','共同读书偏好')]);f.review.mockResolvedValue({kind:'prepared',planId:'p',questions:['归属待确认']} as any);
 f.apply.mockResolvedValue({appliedRecordIds:['new'],heldRecordIds:['b'],held:1,questions:['归属待确认'],projectionPending:0,projectionErrors:[]});
 const s=await f.runner().runBatch();expect(s.appliedRecords).toBe(1);expect(s.appliedOperations).toBe(1);expect(s.heldRecords).toBe(1);expect(s.heldGroups).toBe(1);expect(s.state).not.toBe('completed');expect(s.items[0].planId).toBe('p');
});
it('recovers projection with the committed plan after authority versions changed, without inflating application counts',async()=>{
 const f=fixture([record('a')]);f.review.mockResolvedValue({kind:'prepared',planId:'committed'} as any);
 f.apply.mockImplementationOnce(async()=>{f.records[0].version++;return {appliedRecordIds:['a'],projectionPending:1,projectionErrors:['索引离线']};});
 const r=f.runner();await r.runBatch();expect(r.status().appliedRecords).toBe(1);expect(r.status().state).not.toBe('completed');
 f.apply.mockResolvedValue({appliedRecordIds:[],projectionPending:0,projectionErrors:[]});
 const s=await f.runner().runBatch();expect(s.appliedRecords).toBe(1);expect(s.appliedOperations).toBe(1);expect(s.projectionPending).toBe(0);expect(s.errorGroups).toBe(0);expect(f.review).toHaveBeenCalledTimes(1);expect(f.apply.mock.calls.map(x=>x[0])).toEqual(['committed','committed']);
});
it('a source retracted during review is integrity checked on resumption and never applied',async()=>{
 const f=fixture([record('a')]);f.review.mockImplementationOnce(async()=>{f.records[0].status='retracted';f.records[0].version++;return {kind:'prepared',planId:'withdrawn'} as any;});const r=f.runner();
 await r.runBatch();expect(f.apply).not.toHaveBeenCalled();const s=await f.runner().runBatch();expect(f.review).toHaveBeenCalledTimes(1);expect(s.deepReviewedRecords).toBe(0);expect(s.integrityCheckedRecords).toBe(1);
});
it('reuses real unchanged singleton verification after restart, but policy revisions invalidate it',async()=>{
 const f=fixture([record('a','AAAAA')]);await f.runner().runBatch();f.records.push(record('b','ZZZZZ'));
 const r=f.runner();await r.runBatch();expect(r.status().reusedRecords).toBe(1);expect(f.review).toHaveBeenCalledTimes(2);
 f.policy('p2');await f.runner().runBatch();expect(f.review).toHaveBeenCalledTimes(4);
});
it('Chinese character ngrams discover related cards even without an injected semantic callback',async()=>{
 const f=fixture([record('a','用户喜欢阅读中文教材'),record('b','用户热爱阅读中文资料')]);await f.runner().runBatch({maxGroups:1});
 expect(f.review.mock.calls[0][0]).toHaveLength(2);
});
it('does not reuse a held singleton as unchanged when another generation is forced by policy',async()=>{
 const f=fixture([record('a')]);f.review.mockResolvedValue({kind:'needs_confirmation',questions:['核对来源']} as any);await f.runner().runBatch();
 f.policy('p2');const r=f.runner();await r.runBatch();expect(r.status().heldRecords).toBe(1);expect(r.status().reusedRecords).toBe(0);expect(f.review).toHaveBeenCalledTimes(2);
});
it('does not reopen its own committed versions and caches source-verified new output IDs',async()=>{
 const f=fixture([record('a')]);f.review.mockResolvedValue({kind:'prepared',planId:'p'} as any);f.apply.mockImplementation(async()=>{
  f.records[0].version++;f.records[0].status='superseded';f.records.push(record('new','来源编译后的新卡片'));
  return {appliedRecordIds:['a','new'],heldRecordIds:[]};
 });const r=f.runner();await r.runBatch();await r.runBatch();await r.runBatch();
 expect(f.review).toHaveBeenCalledTimes(1);expect(f.apply).toHaveBeenCalledTimes(1);expect(r.status().reusedRecords).toBe(1);expect(r.status().integrityCheckedRecords).toBe(1);
});

it('HTTP402 source failure is retained across batches and restart without another paid review',async()=>{
 const f=fixture([record('a','GPT型号查询')]);f.review.mockRejectedValue(new Error('DeepSeek HTTP402'));await f.runner().runBatch();
 const before=structuredClone(f.runner().status().items);await f.runner().runBatch();await f.runner().runBatch();expect(f.review).toHaveBeenCalledTimes(1);expect(f.runner().status().items).toEqual(before);expect(f.runner().status().errorRecords).toBe(1);
});
it('a new merely similar card cannot pull unchanged reviewed facts into another deep review',async()=>{
 const f=fixture([record('a','喜欢阅读中文历史资料'),record('b','喜欢阅读中文历史书籍')]),r=f.runner();await r.runBatch();
 f.records.push(record('c','喜欢阅读中文历史文章'));await r.runBatch();expect(f.review.mock.calls).toHaveLength(2);expect(f.review.mock.calls[1][0].map(x=>x.id)).toEqual(['c']);
});
it('explicit recovery retries the preserved HTTP402 group only when requested',async()=>{
 const f=fixture([record('a','模型知识问题')]);f.review.mockRejectedValueOnce(new Error('HTTP402'));const r=f.runner();await r.runBatch();expect(r.status().errorRecords).toBe(1);await r.runBatch({retryFailed:true});expect(f.review).toHaveBeenCalledTimes(2);expect(r.status().errorRecords).toBe(0);
});
it('changing policy keeps the complete prior checkpoint including failure details',async()=>{
 const f=fixture([record('a')]);f.review.mockRejectedValueOnce(new Error('HTTP402'));const r=f.runner();await r.runBatch();const old=r.status().generationId;f.policy('p2');await r.runBatch();
 const archive=JSON.parse(f.state.get('sumoer.memory-consolidation.v1.generation.'+old)!);expect(archive.items[0].error).toBe('HTTP402');expect(archive.members[0].outcome).toBe('error');
});
