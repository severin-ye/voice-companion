import {expect,it,vi} from 'vitest';
import {DreamCoordinator} from '../server/dream.js';
import {appendRecord,deriveRecord,readLedger,memorySemanticFingerprint} from '../server/memory/evidence.js';
import {memoryPolicyTexts} from '../server/memory/policy-revision.js';
import {constrainMaintenanceCompilation} from '../server/memory/source-compiler.js';

it('restart and empty idle never scan the library or requeue HTTP402 failures',async()=>{
 const store={nextPendingDreamSession:()=>undefined,requeueFailedDreams:vi.fn()};
 const runMemoryConsolidation=vi.fn();const c=new DreamCoordinator(store as any,{dreamSession:async()=>0,runMemoryConsolidation});
 c.resumePending();await c.waitForIdle();expect(runMemoryConsolidation).not.toHaveBeenCalled();expect(store.requeueFailedDreams).not.toHaveBeenCalled();c.dispose();
});
it('audit-only changes do not create a version or refresh first recorded time',()=>{
 const ledger=readLedger({getState:()=>undefined}),a=deriveRecord('a','咖啡偏好\n\n我长期喜欢黑咖啡。','preference',{source:'dream'});appendRecord(ledger,a);
 const prior=structuredClone(ledger.records.a);appendRecord(ledger,{...prior,recordedAt:'2099-01-01',metadata:{...prior.metadata,consolidationPlanId:'new',appliedFingerprints:['new']}});
 expect(ledger.records.a).toEqual(prior);expect(ledger.versions.a).toHaveLength(1);expect(memorySemanticFingerprint(prior)).toBe(memorySemanticFingerprint({...prior,version:2,metadata:{...prior.metadata,consolidationPlanId:'other'}}));
});
it('unrelated conversation prompts do not invalidate memory policy',()=>{
 expect(memoryPolicyTexts({'memory.source-compilation':'a','chat.reply':'b'})).toEqual(memoryPolicyTexts({'memory.source-compilation':'a','chat.reply':'changed'}));
});
const sem={subject:'user',world:'real',category:'event',priority:'P3',lifecycle:'durable',evidenceStatus:'direct'};
const claim=(memory:string,evidence:string[])=>({memory,kind:'fact' as const,evidence,semantics:sem});
it('target maintenance blocks extra context claims',()=>{
 const compilation={claims:[claim('用户喝黑咖啡。',['我喝黑咖啡']),claim('用户喜欢红茶。',['我喜欢红茶'])],dispositions:[{id:'a',verdict:'supported' as const,claimIndexes:[0],reason:'来源支持'}],questions:[]};
 expect(()=>constrainMaintenanceCompilation(compilation,[])).toThrow(/旁支|目标/);
});
it('one-off historical GPT questions are archived instead of generating durable events',()=>{
 const c={claims:[claim('用户曾询问最新GPT型号名称。',['最新GPT型号叫什么？'])],dispositions:[{id:'a',verdict:'replace' as const,claimIndexes:[0],reason:'原问题'}],questions:[]};
 const result=constrainMaintenanceCompilation(c,[]);expect(result.claims).toEqual([]);expect(result.dispositions[0].verdict).toBe('obsolete');
});
it('explicitly saved long-term statements survive the value gate',()=>{
 const c={claims:[claim('用户长期喜欢黑咖啡。',['请记住，我长期喜欢黑咖啡。'])],dispositions:[{id:'a',verdict:'supported' as const,claimIndexes:[0],reason:'明确保存'}],questions:[]};
 expect(constrainMaintenanceCompilation(c,[]).claims).toHaveLength(1);
});

it('explicit consolidation is one bounded batch, including when more pending work remains',async()=>{
 vi.useFakeTimers();try{
 const runMemoryConsolidation=vi.fn(async()=>({state:'running',pendingRecords:100,errorRecords:0,heldRecords:0}));
 const c=new DreamCoordinator({nextPendingDreamSession:()=>undefined} as any,{dreamSession:async()=>0,runMemoryConsolidation});c.requestConsolidation();await c.waitForIdle();await vi.advanceTimersByTimeAsync(300_000);expect(runMemoryConsolidation).toHaveBeenCalledTimes(1);c.dispose();
 }finally{vi.useRealTimers();}
});
it('the value gate distinguishes a knowledge question without punctuation from a personal concern phrased as a question',()=>{
 const knowledge={claims:[claim('用户询问GPT的型号。',['我想知道最新GPT型号叫什么'])],dispositions:[{id:'a',verdict:'replace' as const,claimIndexes:[0],reason:'原问题'}],questions:[]};expect(constrainMaintenanceCompilation(knowledge,[]).claims).toHaveLength(0);
 const concern={...knowledge,claims:[claim('用户担心明天的考试。',['我很担心明天的考试，怎么办？'])]};expect(constrainMaintenanceCompilation(concern,[]).claims).toHaveLength(1);
});
