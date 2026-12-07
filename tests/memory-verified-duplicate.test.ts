import {it,expect,vi}from'vitest';
import{SumoerMemory}from'../server/memory.js';
import{deriveRecord,LEDGER_KEY,readLedger}from'../server/memory/evidence.js';

it('exact timeless proposition remains a duplicate when extraction alternates fact and preference',async()=>{
 const quote='我最喜欢青色陶瓷花盆。',at='2026-10-01 00:00:00';
 const metadata={subject:'user',world:'real',category:'stable_fact',lifecycle:'durable',evidenceStatus:'direct',source:'conversation',sources:[{turnId:1,role:'user',quote,original:quote,sourceVersion:1,at}]};
 const old=deriveRecord('old','用户最喜欢青色陶瓷花盆。','preference',metadata);
 const state=new Map([[LEDGER_KEY,JSON.stringify({schemaVersion:2,records:{old},versions:{old:[old]},migratedIds:[]})]]);
 const memory=new SumoerMemory({getState:(k:string)=>state.get(k)}as any,'unused',{}, {memory:{search:async()=>({results:[]})}as any});
 const incoming=deriveRecord('new',old.memory,'fact',metadata);
 const found=await(memory as any).relatedCurrentCards({kind:'fact',title:'花盆',content:'用户最喜欢青色陶瓷花盆。'},{...incoming.metadata,...incoming});
 expect(found.map((r:any)=>r.id)).toEqual(['old']);
});

it('headings do not invalidate identical verified claim content and a subset still cannot certify a compound card',async()=>{
 const original='用户喜欢安静陪伴，也喜欢简短回答。';const source={turnId:1,role:'user',quote:original,original,sourceVersion:1};
 const old=deriveRecord('old','## 陪伴偏好\n\n'+original,'preference',{sources:[source]});const state=new Map([[LEDGER_KEY,JSON.stringify({schemaVersion:2,records:{old},versions:{old:[old]},migratedIds:[]})]]);
 let projection={memory:old.memory,metadata:old.metadata};const update=vi.fn(async(_id:string,value:any)=>{projection={...projection,metadata:value.metadata};});
 const store={getState:(k:string)=>state.get(k),setState:(k:string,v:string)=>state.set(k,v)};
 const memory=new SumoerMemory(store as any,'unused',{}, {memory:{get:async()=>projection,update}as any});
 await expect((memory as any).supplementEvidence('old',{sourceCompilationVerified:true,verifiedClaimMemory:'用户喜欢简短回答。'})).rejects.toThrow('不能认证整张旧卡');expect(update).not.toHaveBeenCalled();
 await expect((memory as any).supplementEvidence('old',{sourceCompilationVerified:true,verifiedClaimMemory:original,sources:[source]})).resolves.toBeUndefined();expect(update).toHaveBeenCalledOnce();expect(readLedger(store as any).records.old.memory).toBe(old.memory);
});

it('a verified duplicate uses the fully verified old-and-new source set instead of failing partial-evidence promotion',async()=>{
 const oldQuote='我喜欢安静陪伴，也喜欢简短回答。',newQuote='请记住，我喜欢简短回答。';
 const source=(id:number,quote:string)=>({turnId:id,sessionId:'s',role:'user' as const,quote,original:quote,sourceVersion:1});
 const sem={subject:'user',world:'real',category:'communication_preference',priority:'P1',lifecycle:'durable',evidenceStatus:'direct',status:'current'};
 const old=deriveRecord('old','## 陪伴偏好\n\n用户喜欢安静陪伴，也喜欢简短回答。','preference',{...sem,sources:[source(1,oldQuote)]});
 const state=new Map([[LEDGER_KEY,JSON.stringify({schemaVersion:2,records:{old},versions:{old:[old]},migratedIds:[]})]]);
 let projection={id:'old',memory:old.memory,metadata:{...old.metadata,...old}};
 const backend={get:async()=>projection,getAll:async()=>({results:[projection]}),search:async()=>({results:[projection]}),update:vi.fn(async(_id:string,change:any)=>{projection={...projection,...(change.text?{memory:change.text}:{}),metadata:change.metadata};})};
 const complete=vi.fn(async(input:any)=>({provider:'deepseek' as const,text:input.system.includes('最终完整正文')?JSON.stringify({allow:true,reason:'旧原话支持安静陪伴，新原话再次支持简短回答。',...sem}):JSON.stringify({action:'skip_duplicate',targetId:'old',title:'陪伴偏好',content:'用户喜欢安静陪伴，也喜欢简短回答。',reason:'原卡完整包含新增含义'})}));
 const store={getState:(k:string)=>state.get(k),setState:(k:string,v:string)=>state.set(k,v),clearState:(k:string)=>state.delete(k),appendMemoryReconciliationLog:vi.fn()};
 const memory=new SumoerMemory(store as any,'unused',{}, {memory:backend as any,completeChat:complete});
 vi.spyOn(memory as any,'compileSourceClaims').mockResolvedValue({claims:[],dispositions:[{id:'old',verdict:'supported',claimIndexes:[0]}],questions:[]});
 const incoming={...sem,source:'conversation',semanticReviewed:true,sourceCompilationVerified:true,verifiedClaimMemory:'用户喜欢简短回答。',replaceSupportSources:true,currentUserText:newQuote,evidence:[newQuote],sources:[source(2,newQuote)],contextTurns:[{id:2,sessionId:'s',role:'user',content:newQuote}]};
 const outcome=await(memory as any).reconcileAndWriteLocked({kind:'preference',title:'简短回答',content:'用户喜欢简短回答。'},incoming);
 expect(outcome).toBe('existing');expect(readLedger(store as any).records.old.memory).toBe(old.memory);expect(readLedger(store as any).records.old.sources.map(s=>s.turnId)).toEqual([1,2]);
});
