import {afterEach,describe,expect,it,vi} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemoryProtection} from '../server/memory/protected.js';
import {SumoerMemory} from '../server/memory.js';
import {ConversationStore} from '../server/store.js';
import {appendRecord,deriveRecord,LEDGER_KEY,readLedger} from '../server/memory/evidence.js';

const temporary:string[]=[];
afterEach(()=>{for(const p of temporary.splice(0))rmSync(p,{recursive:true,force:true});});
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'sumoer-protection-'));temporary.push(dir);
 const file=join(dir,'holds.json');writeFileSync(file,JSON.stringify(['held']));
 const protection=new MemoryProtection({SUMOER_MEMORY_HOLD_IDS_FILE:file});
 const initial={records:{held:{id:'held',memory:'原文',metadata:{keep:true}},other:{id:'other',memory:'其他'}},versions:{held:[{version:1}],other:[]}};
 let value=JSON.stringify(initial);
 const raw={getState:()=>value,setState:vi.fn((_key:string,next:string)=>{value=next;}),clearState:vi.fn((_key:string,_expected:string)=>{value='';})};
 return{protection,store:protection.protectStore(raw),raw,initial};
}
describe('private held-memory protection',()=>{
 it('validates skipped JSON, refreshes after external state changes, and never confuses absence with text',()=>{
  const f=fixture();const preserved=structuredClone(f.initial);preserved.records.other.memory='外部更新';
  f.raw.setState('sumoer.memory-ledger.v2',JSON.stringify(preserved));
  const next=structuredClone(preserved);next.records.other.memory='再更新';
  f.store.setState('sumoer.memory-ledger.v2',JSON.stringify(next));
  expect(()=>f.store.setState('sumoer.memory-ledger.v2',JSON.stringify(next).slice(0,-1)+',"unrelated":[1,]}')).toThrow(/无法核对/);
  f.raw.clearState('sumoer.memory-ledger.v2','');
  expect(()=>f.store.setState('sumoer.memory-ledger.v2','missing')).toThrow(/无法核对/);
 });
 it('validates an entire atomic batch before writing unrelated entries or logs',()=>{
  const f=fixture(),atomic=vi.fn(),claim=vi.fn();
  const store=f.protection.protectStore({...f.raw,setStatesAtomic:atomic,claimState:claim});
  const next=structuredClone(f.initial);next.versions.held.push({version:2});
  for(const entries of [[{key:'receipt',value:'yes'},{key:LEDGER_KEY,value:JSON.stringify(next)}],[{key:LEDGER_KEY,value:JSON.stringify(next)},{key:'receipt',value:'yes'}]])expect(()=>store.setStatesAtomic(entries,[])).toThrow(/受保护/);
  expect(atomic).not.toHaveBeenCalled();expect(()=>store.claimState(LEDGER_KEY,JSON.stringify(next))).toThrow(/受保护/);expect(claim).not.toHaveBeenCalled();
  store.setStatesAtomic([{key:LEDGER_KEY,value:JSON.stringify(f.initial)}],[]);expect(atomic).toHaveBeenCalledOnce();
 });
 it('integrates guarded store and backend into SumoerMemory including migration and manual CRUD',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'sumoer-protection-integration-'));temporary.push(dir);
  const file=join(dir,'holds.json');writeFileSync(file,'["held"]');
  const store=new ConversationStore(join(dir,'conversations.db'));
  try{
   const text='阅读偏好\n\n用户喜欢阅读中文资料。';
   const ledger=readLedger(store);appendRecord(ledger,deriveRecord('held',text,'preference',{subject:'user',world:'real',category:'stable_fact',status:'current',evidenceStatus:'direct'}));store.setState(LEDGER_KEY,JSON.stringify(ledger));
   const indexed=new Map([['held',{id:'held',memory:text,metadata:{kind:'preference'}}]]);
   const backend={get:vi.fn(async(id:string)=>indexed.get(id)),getAll:vi.fn(async()=>({results:[...indexed.values()]})),update:vi.fn(async(id:string,value:any)=>{const old=indexed.get(id)!;indexed.set(id,{...old,memory:value.text||old.memory,metadata:{...old.metadata,...value.metadata}});}),delete:vi.fn(async(id:string)=>{indexed.delete(id);})};
   const service=new SumoerMemory(store,'unused',{SUMOER_MEMORY_HOLD_IDS_FILE:file},{memory:backend as any});expect(service.heldMemoryCount).toBe(1);
   const before=store.getState(LEDGER_KEY);await service.upgradeLegacyMemoryRecords();expect(store.getState(LEDGER_KEY)).toBe(before);
   await expect(service.updateCardLocked('held',{title:'阅读偏好',content:'用户喜欢阅读英文资料。',kind:'preference'})).rejects.toThrow(/受保护/);expect(backend.update).not.toHaveBeenCalled();
   await expect(service.deleteLocked('held')).rejects.toThrow(/受保护/);expect(backend.delete).not.toHaveBeenCalled();
   (service as any).allowedByStoredRules=async()=>true;
   await service.updateCard('held',{title:'阅读偏好',content:'用户喜欢阅读英文资料。',kind:'preference'});expect(backend.update).toHaveBeenCalledOnce();expect(readLedger(store).records.held.memory).toContain('英文');
   await service.delete('held');expect(backend.delete).toHaveBeenCalledOnce();expect(readLedger(store).records.held.status).toBe('retracted');
   const next=readLedger(store);next.records.held.memory='自动重写';expect(()=>(service as any).store.setStatesAtomic([{key:LEDGER_KEY,value:JSON.stringify(next)}])).toThrow(/受保护/);
  }finally{store.close();}
 });
 it('blocks held record/version changes and clearing before ledger mutation; allows unrelated writes',()=>{
  const f=fixture();
  for(const mutate of [(d:any)=>d.records.held.memory='改写',(d:any)=>d.versions.held.push({version:2}),(d:any)=>delete d.records.held,(d:any)=>d.records.held.metadata.keep=false]){
   const next=structuredClone(f.initial);mutate(next);expect(()=>f.store.setState('sumoer.memory-ledger.v2',JSON.stringify(next))).toThrow(/受保护/);
  }
  expect(()=>f.store.clearState('sumoer.memory-ledger.v2','unused')).toThrow(/受保护/);
  expect(f.raw.setState).not.toHaveBeenCalled();expect(f.raw.clearState).not.toHaveBeenCalled();
  const next=structuredClone(f.initial);next.records.other.memory='改其他';f.store.setState('sumoer.memory-ledger.v2',JSON.stringify(next));expect(f.raw.setState).toHaveBeenCalledOnce();
 });
 it('blocks vector update/delete before physical changes and allows other IDs',async()=>{
  const f=fixture(),raw={update:vi.fn(async(_id:string,_value:unknown)=>undefined),delete:vi.fn(async(_id:string)=>undefined)},backend=f.protection.protectBackend(raw);
  await expect(async()=>backend.update('held',{})).rejects.toThrow(/受保护/);await expect(async()=>backend.delete('held')).rejects.toThrow(/受保护/);
  expect(raw.update).not.toHaveBeenCalled();expect(raw.delete).not.toHaveBeenCalled();await backend.update('other',{});await backend.delete('other');expect(raw.update).toHaveBeenCalledOnce();expect(raw.delete).toHaveBeenCalledOnce();
 });
 it('manual allowance is scoped to one ID and async context, never parallel automatic work',async()=>{
  const f=fixture(),raw={update:vi.fn(async(_id:string,_value:unknown)=>undefined)},backend=f.protection.protectBackend(raw);
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const manual=f.protection.withManualEdit('held',async()=>{await gate;await backend.update('held',{});const next=structuredClone(f.initial);next.records.held.memory='用户改';f.store.setState('sumoer.memory-ledger.v2',JSON.stringify(next));});
  await expect(async()=>backend.update('held',{})).rejects.toThrow(/受保护/);release();await manual;
  await expect(async()=>backend.update('held',{})).rejects.toThrow(/受保护/);expect(raw.update).toHaveBeenCalledOnce();
 });
 it('fails closed for missing, malformed, duplicate or non-string configured IDs',()=>{
  const dir=mkdtempSync(join(tmpdir(),'sumoer-protection-'));temporary.push(dir);const file=join(dir,'holds.json');
  expect(()=>new MemoryProtection({SUMOER_MEMORY_HOLD_IDS_FILE:file})).toThrow();
  for(const invalid of ['oops','{}','[1]','["a","a"]','[""]']){writeFileSync(file,invalid);expect(()=>new MemoryProtection({SUMOER_MEMORY_HOLD_IDS_FILE:file})).toThrow();}
  writeFileSync(file,'{"ids":["held"]}');expect(new MemoryProtection({SUMOER_MEMORY_HOLD_IDS_FILE:file}).count).toBe(1);expect(new MemoryProtection({}).count).toBe(0);
 });
});
