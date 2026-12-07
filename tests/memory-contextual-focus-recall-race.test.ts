import {expect,it,vi} from 'vitest';
import {SumoerMemory} from '../server/memory.js';
import {deriveRecord,LEDGER_KEY} from '../server/memory/evidence.js';
const prior='以前我说过喜欢给备用资料柜使用红色文件夹。';
const current='现在换成绿色请更新，但没执行成功就别说已经改好了。';
function fixture(){const states=new Map<string,string>();const store={getState:(k:string)=>states.get(k),setState:(k:string,v:string)=>states.set(k,v)} as any;return {states,store};}
it('real preparation and durable writer compile the current correction, retaining both exact source turns',async()=>{
 const t=fixture();const complete=vi.fn(async()=>{throw new Error('该确定字段变更不应依赖模型重写');});
 const service=new SumoerMemory(t.store,'unused',{}, {memory:{getAll:async()=>({results:[]}),search:async()=>({results:[]})} as any,completeChat:complete});
 const reconcile=vi.spyOn(service as any,'reconcileAndWrite').mockResolvedValue('written');
 const turns=[{id:1,sessionId:'s',role:'user' as const,content:prior},{id:2,sessionId:'s',role:'user' as const,content:current}];
 // Canonical identity is checked by the real durable writer.
 t.store.listSessionTurns=()=>turns;
 const result=await service.prepareMemoryTurn({sessionId:'s',responseId:'r',userText:current,turns});
 expect(result.receipt,JSON.stringify(result.receipt)).toMatchObject({written:1,rejected:0,failed:0});expect(result.receipt?.extractionAudit?.uncovered).toEqual([]);
 expect(complete).not.toHaveBeenCalled();expect(reconcile).toHaveBeenCalledOnce();expect(reconcile.mock.calls[0][0]).toMatchObject({content:'用户喜欢给备用资料柜使用绿色文件夹。',kind:'preference'});const metadata=reconcile.mock.calls[0][1] as any;
 expect(metadata.currentUserText).toBe(current);expect(metadata.contextTurns).toEqual(expect.arrayContaining(turns));expect(metadata.evidence).toEqual(expect.arrayContaining([prior,current]));
 expect(turns.map(t=>t.content)).toEqual([prior,current]);
});
function published(id='blue',status='current',evidenceStatus='direct'){
 const text='我喜欢蓝色书签。';return deriveRecord(id,text,'preference',{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable',status,evidenceStatus,sources:[{turnId:1,sessionId:'s',role:'user',quote:text,original:text,sourceVersion:1}]});
}
it.each([['current','direct',true],['candidate','inferred',false],['superseded','direct',false]])('reprojects late vector results using latest %s/%s ledger without another provider call',async(status,evidenceStatus,direct)=>{
 const t=fixture();let release!:()=>void;const latch=new Promise<void>(r=>release=r);
 const search=vi.fn(async()=>{await latch;return {results:[{id:'blue',memory:'我喜欢蓝色书签。',score:.9,metadata:{kind:'preference'}}]};});
 const service=new SumoerMemory(t.store,'unused',{}, {memory:{search} as any});
 const pending=service.queryMemory('蓝色书签',8,undefined,{world:'real'});expect(search).toHaveBeenCalledTimes(3);
 const record=published('blue',status,evidenceStatus);const raw=JSON.stringify({schemaVersion:2,records:{blue:record},versions:{blue:[record]},migratedIds:[]});t.states.set(LEDGER_KEY,raw);release();
 const result=await pending;expect(search).toHaveBeenCalledTimes(3);expect(t.states.get(LEDGER_KEY)).toBe(raw);
 if(direct){expect(result.sources[0]).toMatchObject({id:'blue',evidenceStatus:'direct'});expect(result.sources[0].allowedUse).not.toBe('review_only');expect(result.review).toHaveLength(0);}else expect(result.sources).toHaveLength(0);
});
it('unchanged ledger queries only once, and pre-cancellation never calls the backend',async()=>{
 const t=fixture();const search=vi.fn(async()=>({results:[]}));const service=new SumoerMemory(t.store,'unused',{}, {memory:{search} as any});
 await service.queryMemory('蓝色书签',8,undefined,{world:'real'});expect(search).toHaveBeenCalledTimes(3);search.mockClear();const abort=new AbortController();abort.abort();await service.queryMemory('蓝色书签',8,abort.signal);expect(search).not.toHaveBeenCalled();
});


it('cancellation during the vector wait prevents reprojection and further external calls',async()=>{
 const t=fixture();let release!:()=>void;const latch=new Promise<void>(r=>release=r);const search=vi.fn(async()=>{await latch;return {results:[]};});
 const service=new SumoerMemory(t.store,'unused',{}, {memory:{search} as any});const abort=new AbortController();const pending=service.queryMemory('蓝色书签',8,abort.signal,{world:'real'});
 expect(search).toHaveBeenCalledTimes(3);const record=published();t.states.set(LEDGER_KEY,JSON.stringify({schemaVersion:2,records:{blue:record},versions:{blue:[record]},migratedIds:[]}));abort.abort();release();
 expect((await pending).status).toBe('error');expect(search).toHaveBeenCalledTimes(3);
});
