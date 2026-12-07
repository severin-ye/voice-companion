import {expect,it,vi} from 'vitest';
import {runPreflightConversation,type RetrievalPlan} from '../server/agent/preflight.js';
import {setPromptOverrideReader} from '../shared/prompt-runtime.js';
import type {ChatInput} from '../server/chat.js';
const none:RetrievalPlan={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
const base:ChatInput={requested:'deepseek',system:'人设',user:'还记得我上次告诉你的书名吗？',env:{}};
function deferred<T>(){let resolve!:(v:T)=>void;const promise=new Promise<T>(r=>resolve=r);return {promise,resolve};}
const tick=async()=>{for(let i=0;i<15;i++)await Promise.resolve();};
it('starts canonical recall before planner releases and reuses exactly one registry call',async()=>{
 const planning=deferred<RetrievalPlan>(),lookup=deferred<any>();
 const memory=vi.fn((_query:string,_topK:number,_signal:AbortSignal)=>lookup.promise),answer=vi.fn(async()=> '真实回答');
 const work=runPreflightConversation({...base,agent:{queryMemory:memory}},()=>planning.promise,answer);
 await tick();const started=memory.mock.calls.length;
 lookup.resolve({status:'ok',data:{fact:'书名'}});planning.resolve({...none,memoryQuery:'planner rewrite'});await work;
 expect(started).toBe(1);expect(memory).toHaveBeenCalledOnce();expect(memory.mock.calls[0][0]).toBe(base.user);
});
it.each(['这个','刚才那个','假设我上次告诉你的书名','请联网查我上次说过的书名'])('keeps unsafe request %s serial',async user=>{
 const planning=deferred<RetrievalPlan>(),memory=vi.fn(async()=>({status:'ok' as const}));
 const work=runPreflightConversation({...base,user,agent:{queryMemory:memory}},()=>planning.promise,async()=> '回答');
 await tick();expect(memory).not.toHaveBeenCalled();planning.resolve(none);await work;
});
it.each(['agent.conversation.03','agent.conversation.06','agent.preflight-plan'])('saved policy %s disables local prefetch',async id=>{
 const restore=setPromptOverrideReader(key=>key===id?'custom policy':undefined);
 try {const planning=deferred<RetrievalPlan>(),memory=vi.fn(async()=>({status:'ok' as const}));
 const work=runPreflightConversation({...base,agent:{queryMemory:memory}},()=>planning.promise,async()=> '回答');
 await tick();expect(memory).not.toHaveBeenCalled();planning.resolve(none);await work;}finally{restore();}
});
it.each(['clarify','cancel','exception'])('aborts unused lookup on %s and blocks late output',async kind=>{
 const planning=deferred<RetrievalPlan>(),lookup=deferred<any>(),controller=new AbortController(),publish=vi.fn();let signal:AbortSignal|undefined;
 const memory=vi.fn(async(_q,_k,s)=>{signal=s;return lookup.promise;});
 const work=runPreflightConversation({...base,signal:controller.signal,agent:{queryMemory:memory}},()=>planning.promise,async()=> '回答',publish);
 const checked=kind==='cancel'?expect(work).rejects.toThrow('stop'):kind==='exception'?expect(work).rejects.toThrow():expect(work).resolves.toHaveProperty('text','请说明书名');
 await tick();if(kind==='cancel')controller.abort(new Error('stop'));else planning.resolve(kind==='exception'?{} as RetrievalPlan:{...none,clarificationQuestion:'请说明书名'});
 await checked;expect(signal?.aborted).toBe(true);lookup.resolve({status:'ok',data:{fact:'late'}});await tick();expect(publish).not.toHaveBeenCalled();
});
it.each([true,false])('projects duplicate data only when every field is duplicated: %s',async duplicate=>{
 const fact={items:[{b:2,a:1}]};const raw={status:'ok' as const,fact,metadata:{keep:1},data:{fact:structuredClone(fact),...(duplicate?{}:{unique:{provenance:'preserve'}})}};
 const original=structuredClone(raw);const memory=vi.fn(async()=>raw);
 await runPreflightConversation({...base,agent:{queryMemory:memory}},async()=>none,async messages=>{
 const receipt=JSON.parse(messages.at(-2)!.content!);const result=receipt.evidence[0].result;
 expect(result.fact).toEqual(fact);expect(result.metadata).toEqual({keep:1});expect(result.status).toBe('ok');
 if(duplicate)expect(result).not.toHaveProperty('data');else expect(result.data.unique).toEqual({provenance:'preserve'});return '回答';});expect(raw).toEqual(original);
});

it('pending current speech is not prefetched',async()=>{
 const planning=deferred<RetrievalPlan>(),memory=vi.fn(async()=>({status:'ok' as const}));
 const work=runPreflightConversation({...base,currentUserSourceStatus:'pending',agent:{queryMemory:memory}},()=>planning.promise,async()=> '回答');
 await tick();expect(memory).not.toHaveBeenCalled();planning.resolve(none);await work;
});
it('retains arrays, differing fields, error and metadata in model receipts',async()=>{
 for(const data of [[1,2],{fact:'different'},{fact:'same',unique:7}]) {
 const raw={status:'error' as const,error:'original failure',fact:'same',metadata:{keep:1},data};
 await runPreflightConversation({...base,user:'请看记忆',agent:{queryMemory:async()=>raw}},async()=>({...none,memoryQuery:'query'}),async messages=>{
 expect(JSON.parse(messages.at(-2)!.content!).evidence[0].result).toEqual(raw);return '回答';});
 }
});
it('compaction never changes the original dependent planner input',async()=>{
 const fact={items:['source']},raw={status:'ok' as const,fact,data:{fact}};let calls=0;
 // Search is unavailable, so use a second plan that does not request public data.
 const result=await runPreflightConversation({...base,webSearch:true,env:{DEEPSEEK_API_KEY:'fixture'},agent:{queryMemory:async()=>raw}},async input=>{
 if(++calls===1)return {...none,memoryQuery:'lookup',searchAfterMemory:true};
 expect(input.memoryResult).toBe(raw);expect(input.memoryResult?.data).toEqual({fact});return none;
 },async()=> 'unused');expect(calls).toBe(2);expect(result.text).toContain('尚未完成联网查询');
});
