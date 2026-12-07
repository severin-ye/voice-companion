import { describe, expect, it, vi } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { MemorySyncService, MemorySyncRequestSchema } from '../server/memory-sync.js';
import { SumoerMemory } from '../server/memory.js';
import { readLedger, LEDGER_KEY, deriveRecord, appendRecord, sourcesFor } from '../server/memory/evidence.js';
function fixture() {
 const states=new Map<string,string>();
 const store={getState:(k:string)=>states.get(k),setState:vi.fn((k:string,v:string)=>{states.set(k,v);}),appendMemoryReconciliationLog:vi.fn()};
 const quote='用户长期喜欢红茶。', turns=[{id:1,role:'user' as const,content:quote}];
 const metadata={kind:'fact',world:'fictional',priority:'P1',sources:sourcesFor([quote],turns),evidence:[quote],contextTurns:turns};
 const cards=new Map<string,any>([['m1',{id:'m1',memory:'## 茶饮偏好\n\n'+quote,metadata}]]);
 const backend={get:vi.fn(async(id:string)=>cards.get(id)||null),getAll:vi.fn(async()=>({results:[]})),
 update:vi.fn(async(id:string,change:any)=>{const old=cards.get(id);cards.set(id,{...old,memory:change.text||old.memory,metadata:{...old.metadata,...change.metadata}});}),
 delete:vi.fn(async(id:string)=>{cards.delete(id);})};
 const ledger=readLedger(store);appendRecord(ledger,deriveRecord('m1',cards.get('m1').memory,'fact',metadata));store.setState(LEDGER_KEY,JSON.stringify(ledger));
 const memory=new SumoerMemory(store as any,'unused',{}, {memory:backend as any});
 let content='原始人设';
 const persona={read:()=>content,update:vi.fn((next:string)=>{content=next.trim();})};
 const service=new MemorySyncService({store,memory,persona,storeId:'store',dataIdentity:'identity'});
 const request=(operation:Record<string,unknown>={})=>({schemaVersion:1,storeId:'store',dataIdentity:'identity',operation:{operationId:randomUUID(),target:'memory',kind:'update',memoryId:'m1',baseVersion:1,card:{title:'茶饮偏好',content:'用户长期喜欢绿茶。',kind:'fact'},createdAt:new Date().toISOString(),...operation}});
 return {states,store,cards,backend,memory,persona,service,request};
}
describe('memory operation sync CAS and receipts',()=>{
 it('archived consolidation IDs reject offline edits even when the caller has their latest version',async()=>{
  const f=fixture(),ledger=readLedger(f.store);appendRecord(ledger,{...ledger.records.m1,status:'superseded',metadata:{...ledger.records.m1.metadata,consolidationPlanId:'merge',replacedByIds:['successor']}});f.store.setState(LEDGER_KEY,JSON.stringify(ledger));
  const body=f.request({baseVersion:ledger.records.m1.version});expect(await f.service.apply(body)).toMatchObject({status:'conflict',conflict:{remote:{id:'m1',status:'superseded'}}});expect(f.backend.update).not.toHaveBeenCalled();
 });
 it('applies once, persists receipt across coordinator recreation, and retains old sources and semantics',async()=>{
  const f=fixture(), body=f.request();const first=await f.service.apply(body);
  expect(first.status).toBe('applied');expect((first.record as any)?.version).toBe(2);
  const second=await new MemorySyncService({store:f.store,memory:f.memory,persona:f.persona,storeId:'store',dataIdentity:'identity'}).apply(body);
  expect(second).toEqual(first);expect(f.backend.update).toHaveBeenCalledTimes(1);
  expect((first.record as any)?.sources).toHaveLength(2);expect((first.record as any)?.world).toBe('fictional');expect((first.record as any)?.priority).toBe('P1');
 });
 it('serializes concurrent base versions and stores conflict unchanged',async()=>{
  const f=fixture(), a=f.request(), b=f.request();const receipts=await Promise.all([f.service.apply(a),f.service.apply(b)]);
  expect(receipts.map(x=>x.status)).toEqual(['applied','conflict']);
  expect(receipts[1].conflict?.local).toEqual(b.operation);expect(receipts[1].conflict?.remoteVersion).toBe(2);
  expect(await f.service.apply(b)).toEqual(receipts[1]);expect(f.backend.update).toHaveBeenCalledTimes(1);
 });
 it('rejects ID reuse with changed body and identity mismatch without mutation',async()=>{
  const f=fixture(), body=f.request();await f.service.apply(body);
  await expect(f.service.apply({...body,operation:{...body.operation,baseVersion:2}})).rejects.toMatchObject({code:'operation_id_reused',statusCode:400});
  const bad=f.request();bad.storeId='other';expect(await f.service.apply(bad)).toMatchObject({status:'rejected',errorCode:'identity_mismatch'});
  expect(f.backend.update).toHaveBeenCalledTimes(1);
 });
 it('retains delete tombstone and versions, rejects stale edits and never resurrects',async()=>{
  const f=fixture(), edit=f.request(), del=f.request({kind:'delete',card:undefined});
  expect(await f.service.apply(del)).toMatchObject({status:'applied',record:{status:'retracted',version:2}});
  expect(await f.service.apply(del)).toMatchObject({status:'applied'});
  expect(await f.service.apply(edit)).toMatchObject({status:'conflict',conflict:{remote:{status:'retracted'}}});
  expect(f.backend.delete).toHaveBeenCalledTimes(1);expect(readLedger(f.store).versions.m1).toHaveLength(2);
 });
 it('detects a normal queued edit before sync CAS comparison',async()=>{
  const f=fixture(), body=f.request();const normal=f.memory.updateCard('m1',{title:'原手机修改',content:'用户长期喜欢白茶。'});
  const receipt=f.service.apply(body);await normal;expect(await receipt).toMatchObject({status:'conflict',conflict:{remoteVersion:2}});
 });
 it('recovers index write after interrupted ledger persistence without applying twice',async()=>{
  const f=fixture(), body=f.request();const original=f.store.setState.getMockImplementation()!;let fail=true;
  f.store.setState.mockImplementation((k,v)=>{if(k===LEDGER_KEY&&fail){fail=false;throw Error('disk failure');}original(k,v);});
  await expect(f.service.apply(body)).rejects.toThrow();expect(f.backend.update).toHaveBeenCalledTimes(1);
  expect(await f.service.apply(body)).toMatchObject({status:'applied',record:{version:2}});expect(f.backend.update).toHaveBeenCalledTimes(1);
 });
 it('does not overwrite another edit while recovering an uncertain pending operation',async()=>{
  const f=fixture(), body=f.request();f.backend.update.mockRejectedValueOnce(Error('unknown write outcome'));
  await expect(f.service.apply(body)).rejects.toThrow();await f.memory.updateCard('m1',{title:'手机修改',content:'用户长期喜欢白茶。'});
  expect(await f.service.apply(body)).toMatchObject({status:'rejected',errorCode:'operation_state_uncertain'});
  expect(f.cards.get('m1').memory).toContain('白茶');
 });
 it('compares persona hash and keeps full old/new content in operation journal',async()=>{
  const f=fixture(), hash=createHash('sha256').update(f.persona.read()).digest('hex');
  const body=f.request({target:'persona',kind:'update',memoryId:undefined,baseVersion:undefined,card:undefined,baseHash:hash,content:'更新的人设'});
  expect(await f.service.apply(body)).toMatchObject({status:'applied',record:{content:'更新的人设',hash:createHash('sha256').update('更新的人设').digest('hex')}});expect(await f.service.apply(body)).toMatchObject({status:'applied'});expect(f.persona.update).toHaveBeenCalledTimes(1);
  expect(await f.service.apply(f.request({...body.operation,operationId:randomUUID()}))).toMatchObject({status:'conflict',conflict:{remote:{content:'更新的人设'}}});
  expect([...f.states.values()].some(v=>v.includes('原始人设')&&v.includes('更新的人设'))).toBe(true);
 });

 it('recovers a durable tombstone after projection deletion failure, keeping exactly two versions',async()=>{
  const f=fixture(), body=f.request({kind:'delete',card:undefined});
  f.backend.delete.mockRejectedValueOnce(Error('projection offline'));
  await expect(f.service.apply(body)).rejects.toThrow();expect(readLedger(f.store).records.m1.status).toBe('retracted');
  expect(await f.service.apply(body)).toMatchObject({status:'applied',record:{status:'retracted',version:2}});
  expect(f.cards.has('m1')).toBe(false);expect(readLedger(f.store).versions.m1).toHaveLength(2);
 });
 it('recovers ledger success after receipt persistence failure without a new version',async()=>{
  const f=fixture(), body=f.request(), original=f.store.setState.getMockImplementation()!;let fail=true;
  f.store.setState.mockImplementation((k,v)=>{if(k.startsWith('memory.sync.operation.')&&JSON.parse(v).status==='completed'&&fail){fail=false;throw Error('receipt disk failure');}original(k,v);});
  await expect(f.service.apply(body)).rejects.toThrow();expect(readLedger(f.store).records.m1.version).toBe(2);
  expect(await f.service.apply(body)).toMatchObject({status:'applied',record:{version:2}});expect(f.backend.update).toHaveBeenCalledTimes(1);
 });
 it('keeps ambiguous persona crash journal and never repeats the write based on equal text',async()=>{
  const f=fixture(), hash=createHash('sha256').update(f.persona.read()).digest('hex');
  const body=f.request({target:'persona',kind:'update',memoryId:undefined,baseVersion:undefined,card:undefined,baseHash:hash,content:'新的人设'});
  const original=f.store.setState.getMockImplementation()!;let fail=true;
  f.store.setState.mockImplementation((k,v)=>{if(k.startsWith('memory.sync.operation.')&&JSON.parse(v).status==='completed'&&fail){fail=false;throw Error('receipt disk failure');}original(k,v);});
  await expect(f.service.apply(body)).rejects.toThrow();
  expect(await f.service.apply(body)).toMatchObject({status:'rejected',errorCode:'operation_state_uncertain'});
  expect(f.persona.update).toHaveBeenCalledTimes(1);
  expect(JSON.parse(f.states.get('memory.sync.operation.'+body.operation.operationId)!)).toMatchObject({status:'pending',before:{content:'原始人设'},after:{content:'新的人设'}});
 });
 it('returns the original conflict receipt even after subsequent server changes',async()=>{
  const f=fixture();await f.memory.updateCard('m1',{title:'手机修改',content:'用户长期喜欢白茶。'});
  const body=f.request(), conflict=await f.service.apply(body);
  await f.memory.updateCard('m1',{title:'再次修改',content:'用户长期喜欢黄茶。'});
  expect(await f.service.apply(body)).toEqual(conflict);expect(conflict).toMatchObject({status:'conflict',conflict:{remoteVersion:2}});
 });
 it.each([{baseVersion:0},{baseVersion:1.2},{operationId:'../x'},{createdAt:'yesterday'},{target:'other'},{memoryId:'a'.repeat(201)},{card:{title:'a',content:'x',kind:'bad'}}])('validates malformed operation %j',change=>{
  const f=fixture();expect(MemorySyncRequestSchema.safeParse(f.request(change)).success).toBe(false);
 });
});
