import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ConversationStore} from '../server/store.js';
import {appendRecord,deriveRecord,LEDGER_KEY,readLedger,sourcesFor} from '../server/memory/evidence.js';
import {DeepMemoryConsolidation} from '../server/memory/consolidation-service.js';
import {SumoerMemory} from '../server/memory.js';
const clean:Array<()=>void>=[];
afterEach(()=>clean.splice(0).reverse().forEach(f=>f()));
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'sumoer-deep-'));const store=new ConversationStore(join(dir,'conversations.db'));clean.push(()=>rmSync(dir,{recursive:true,force:true}),()=>store.close());
 store.appendTurn('s','user','我喝咖啡不加糖。');const t=store.listSessionTurns('s')[0];
 const turns=[t],sem={subject:'user',world:'real',category:'communication_preference',priority:'P1',lifecycle:'durable',evidenceStatus:'direct'};
 const text='咖啡偏好\n\n用户喝咖啡不加糖。';const sources=sourcesFor(['我喝咖啡不加糖。'],turns);
 const ledger=readLedger(store);for(const id of ['a','b'])appendRecord(ledger,deriveRecord(id,text,'preference',{...sem,sources,source:'dream'}));store.setState(LEDGER_KEY,JSON.stringify(ledger));
 const indexed=new Map(Object.values(ledger.records).map(r=>[r.id,{id:r.id,memory:r.memory,metadata:{...r.metadata,...r}}]));
 const backend={get:vi.fn(async(id:string)=>indexed.get(id)),update:vi.fn(async(id:string,v:any)=>{const old=indexed.get(id);if(!old)throw Error('missing');indexed.set(id,{...old,memory:v.text||old.memory,metadata:{...old.metadata,...v.metadata}});return{message:'ok'}}),add:vi.fn(async(text:string,o:any)=>{const id='new-'+indexed.size;indexed.set(id,{id,memory:text,metadata:o.metadata});return{results:[{id,memory:text}]}}),getAll:vi.fn(async()=>({results:[...indexed.values()]})),delete:vi.fn(async(id:string)=>{indexed.delete(id)})};
 const compilation={claims:[{memory:'用户喝咖啡不加糖。',kind:'preference',evidence:['我喝咖啡不加糖。'],semantics:sem}],dispositions:['a','b'].map(id=>({id,verdict:'supported',claimIndexes:[0],reason:'原话完整支持'})),questions:[]};
 let busy=false,revision='owner-1';
 const host={store,backend,withBarrier:async<T>(fn:()=>Promise<T>)=>fn(),busy:()=>busy,policyRevision:()=>revision,planSourceRepair:vi.fn(async()=>({id:'source-plan',turns,compilation})),complete:vi.fn(async()=>JSON.stringify({groups:[{title:'咖啡偏好',claimIndexes:[0]}]})),allowed:async()=>true,sourcesCurrent:()=>true,related:async()=>[] as string[]};
 const service=new DeepMemoryConsolidation(host as any);
 return{store,service,backend,indexed,host,turns,setBusy:(v:boolean)=>busy=v,setRevision:(v:string)=>revision=v};
}
it('one atomic authority operation merges duplicates and keeps all historical versions and original turns',async()=>{
 const t=fixture(),before=t.store.listSessionTurns('s'),plan=await t.service.review(Object.values(readLedger(t.store).records));expect(plan.kind).toBe('prepared');
 const r=await t.service.apply(plan.planId!);const ledger=readLedger(t.store);expect(Object.values(ledger.records).filter(x=>x.status==='current')).toHaveLength(1);expect(ledger.records.b.status).toBe('superseded');expect(ledger.versions.a[0].memory).toContain('不加糖');expect(ledger.versions.b).toHaveLength(2);expect(ledger.records.a.metadata.consolidationFacts).toHaveLength(1);expect(ledger.records.a.sources).toHaveLength(1);expect(t.store.listSessionTurns('s')).toEqual(before);expect(r.projectionPending).toBe(0);
 expect(await t.service.apply(plan.planId!)).toEqual(r);expect(ledger.versions.a.length).toBe(readLedger(t.store).versions.a.length);
 expect(t.store.listMemoryReconciliationLogs().logs).toHaveLength(2);expect(t.store.listMemoryReconciliationLogs().logs.every(log=>log.runId===plan.planId)).toBe(true);
});
it('whole-library consolidation preserves active memory rules without asking the source compiler to replace them',async()=>{
 const t=fixture(),ledger=readLedger(t.store);for(const record of Object.values(ledger.records)){record.kind='rule';record.category='rule'}t.store.setState(LEDGER_KEY,JSON.stringify(ledger));
 expect(await t.service.review(Object.values(ledger.records))).toMatchObject({kind:'unchanged'});expect(t.host.planSourceRepair).not.toHaveBeenCalled();expect(readLedger(t.store).records.a.status).toBe('current');
});
it('projection failure leaves one committed authority version and recovers idempotently',async()=>{
 const t=fixture();const p=await t.service.review(Object.values(readLedger(t.store).records));t.backend.update.mockRejectedValueOnce(Error('transport interrupted'));
 const receipt=await t.service.apply(p.planId!);expect(receipt.projectionPending).toBeGreaterThan(0);const versions=readLedger(t.store).versions.a.length;
 await t.service.recover();expect(readLedger(t.store).versions.a).toHaveLength(versions);expect((await t.service.apply(p.planId!)).projectionPending).toBe(0);
});
it('stale manual edits, active calls and owner revision changes prevent the whole commit',async()=>{
 const t=fixture();const p=await t.service.review(Object.values(readLedger(t.store).records));t.setBusy(true);await expect(t.service.apply(p.planId!)).rejects.toThrow(/活动|busy/);t.setBusy(false);t.setRevision('changed');await expect(t.service.apply(p.planId!)).rejects.toThrow(/变化|revision|版本/);expect(readLedger(t.store).records.b.status).toBe('current');
});
it('undo uses version checks and preserves later user edits',async()=>{
 const t=fixture();const p=await t.service.review(Object.values(readLedger(t.store).records));await t.service.apply(p.planId!);
 const ledger=readLedger(t.store);appendRecord(ledger,{...ledger.records.a,memory:'用户后来明确改成喝红茶。',metadata:{source:'manual-edit'}});t.store.setState(LEDGER_KEY,JSON.stringify(ledger));
 await expect(t.service.undo(p.planId!)).rejects.toThrow(/变化|版本|修改/);expect(readLedger(t.store).records.a.memory).toContain('红茶');expect(readLedger(t.store).records.b.status).toBe('superseded');
});
it('undo produces new versions, keeps the merge receipt, and is idempotent',async()=>{
 const t=fixture();const p=await t.service.review(Object.values(readLedger(t.store).records));await t.service.apply(p.planId!);await t.service.undo(p.planId!);const ledger=readLedger(t.store);expect(ledger.records.a.status).toBe('current');expect(ledger.records.b.status).toBe('current');expect(ledger.versions.b).toHaveLength(3);await t.service.undo(p.planId!);expect(readLedger(t.store).versions.b).toHaveLength(3);
});
it('a withdrawn original is never revived by a previously prepared merge',async()=>{
 const t=fixture();const p=await t.service.review(Object.values(readLedger(t.store).records));const ledger=readLedger(t.store);appendRecord(ledger,{...ledger.records.b,status:'retracted'});t.store.setState(LEDGER_KEY,JSON.stringify(ledger));await expect(t.service.apply(p.planId!)).rejects.toThrow(/变化|版本|撤回/);expect(readLedger(t.store).records.b.status).toBe('retracted');
});
it('an uncertain composite keeps its original ID and body as candidate, never reused for the supported fragment',async()=>{
 const t=fixture(),original=t.host.planSourceRepair.getMockImplementation()!;
 t.host.planSourceRepair.mockImplementation(async()=>{const p=structuredClone(await original());Object.assign(p.compilation.dispositions[0],{verdict:'replace',question:'原卡还有未核实的另一项含义。'});return p;});
 const before=readLedger(t.store).records.a.memory,p=await t.service.review(Object.values(readLedger(t.store).records));await t.service.apply(p.planId!);
 const ledger=readLedger(t.store);expect(ledger.records.a.status).toBe('candidate');expect(ledger.records.a.memory).toBe(before);expect(ledger.records.b.status).toBe('current');
 const questions=JSON.parse(t.store.getState('mem0.source-questions.v1')!);expect(questions[0].status).toBe('pending');expect(questions[0].planId).toBe('source-plan');expect(questions[0].input.ids).toEqual(['a','b']);
});
it('SQLite authority/state transactions roll back every field including the backup revision on failure',()=>{
 const t=fixture(),before=t.store.memoryBackupRevision(),write=t.store.setState.bind(t.store);
 vi.spyOn(t.store,'setState').mockImplementation((key,value)=>{if(key==='memory.fail')throw Error('disk write failed');write(key,value)});
 expect(()=>t.store.setStatesAtomic([{key:'memory.first',value:'must rollback'},{key:'memory.fail',value:'fail'}])).toThrow('disk write failed');expect(t.store.getState('memory.first')).toBeUndefined();expect(t.store.memoryBackupRevision()).toBe(before);
});
it('a withdrawn source outside the selected group blocks resurrection of the same fact',async()=>{
 const t=fixture(),ledger=readLedger(t.store);appendRecord(ledger,{...ledger.records.a,id:'withdrawn',status:'retracted'});t.store.setState(LEDGER_KEY,JSON.stringify(ledger));
 const p=await t.service.review([ledger.records.a,ledger.records.b]);await expect(t.service.apply(p.planId!)).rejects.toThrow(/撤回|删除/);expect(readLedger(t.store).records.a.version).toBe(1);
});
it('undo cannot restore an old fact after its source was withdrawn outside this operation',async()=>{
 const t=fixture(),p=await t.service.review(Object.values(readLedger(t.store).records));await t.service.apply(p.planId!);
 const ledger=readLedger(t.store);appendRecord(ledger,{...ledger.records.a,id:'later-withdrawal',status:'retracted'});t.store.setState(LEDGER_KEY,JSON.stringify(ledger));
 await expect(t.service.undo(p.planId!)).rejects.toThrow(/撤回|删除/);expect(readLedger(t.store).records.b.status).toBe('superseded');
});
it('manual save after interrupted undo uses canonical status rather than stale archived projection',async()=>{
 const t=fixture(),p=await t.service.review(Object.values(readLedger(t.store).records));await t.service.apply(p.planId!);
 t.backend.update.mockRejectedValueOnce(Error('projection offline')).mockRejectedValueOnce(Error('projection offline'));
 await t.service.undo(p.planId!);expect(readLedger(t.store).records.b.status).toBe('current');expect(t.indexed.get('b')?.metadata.status).toBe('historical');
 const memory=new SumoerMemory(t.store,'unused',{}, {memory:t.backend as any});
 await memory.updateCard('b',{title:'本人修改',content:'我现在只喝白水。',kind:'preference'});await t.service.recover();
 const edited=readLedger(t.store).records.b;expect(edited.status).toBe('current');expect(edited.memory).toContain('白水');expect(edited.metadata.consolidationFacts).toEqual([]);
});

it('a review with identical content, evidence and semantics returns unchanged without adding lineage-only versions',async()=>{
 const t=fixture(),ledger=readLedger(t.store);delete ledger.records.b;delete ledger.versions.b;ledger.records.a.memory='## 咖啡偏好\n\n用户喝咖啡不加糖。';ledger.versions.a[0]=structuredClone(ledger.records.a);t.store.setState(LEDGER_KEY,JSON.stringify(ledger));
 const original=t.host.planSourceRepair.getMockImplementation()!;t.host.planSourceRepair.mockImplementation(async()=>{const p=structuredClone(await original());p.compilation.dispositions=p.compilation.dispositions.filter(d=>d.id==='a');return p;});
 const before=structuredClone(readLedger(t.store));expect(await t.service.review([ledger.records.a])).toMatchObject({kind:'unchanged'});expect(readLedger(t.store)).toEqual(before);expect(t.backend.add).not.toHaveBeenCalled();
});
it('old uncommitted consolidation plans remain stored but cannot apply without the target boundary',async()=>{
 const t=fixture(),p=await t.service.review(Object.values(readLedger(t.store).records)),key='memory.consolidation.operation.v1.'+p.planId;
 const plan=JSON.parse(t.store.getState(key)!);delete plan.boundaryVersion;t.store.setState(key,JSON.stringify(plan));await expect(t.service.apply(p.planId!)).rejects.toThrow(/旧整理方案/);expect(t.store.getState(key)).toBeTruthy();expect(readLedger(t.store).versions.a).toHaveLength(1);
});
