import {afterEach,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import {join} from 'node:path';
import {PairedBudget} from '../scripts/paired-voice-budget.js';
const roots:string[]=[];
afterEach(()=>{vi.restoreAllMocks();for(const p of roots.splice(0))fs.rmSync(p,{recursive:true,force:true});});
const setup=()=>{const p=fs.mkdtempSync(join(os.tmpdir(),'sumoer-budget-persist-'));roots.push(p);return{db:join(p,'usage.sqlite'),journal:join(p,'budget.json')};};
const call={provider:'deepseek',endpointHost:'api.deepseek.com',service:'chat',model:'deepseek-flash',thinking:'disabled',inputTokenUpperBound:1000,maxTokens:64};
it('retries a transient Windows rename lock without losing the reservation or dispatching twice',()=>{
 const {db,journal}=setup(),ledger=new PairedBudget(db,journal,'one',20);
 const rename=fs.renameSync.bind(fs);let attempts=0;
 vi.spyOn(fs,'renameSync').mockImplementation((a,b)=>{if(++attempts<3)throw Object.assign(new Error('locked'),{code:'EPERM'});return rename(a,b);});
 try{ledger.start('once',call);ledger.finish('once',{status:'error'});expect(ledger.count).toBe(1);expect(ledger.pending).toBe(0);expect(JSON.parse(fs.readFileSync(journal,'utf8'))).toHaveLength(1);}finally{ledger.close();}
});
it('refuses to disregard an unresolved temporary reservation on restart',()=>{
 const {db,journal}=setup();fs.writeFileSync(journal,'[]');fs.writeFileSync(journal+'.tmp',JSON.stringify([{id:'not-yet-durable',held:.1}]));
 expect(()=>new PairedBudget(db,journal,'two',20)).toThrow(/temporary|recover|reservation/i);
 expect(fs.existsSync(journal+'.tmp')).toBe(true);
});
it('does not retry a permanent filesystem error or erase its conservative evidence',()=>{
 const {db,journal}=setup(),ledger=new PairedBudget(db,journal,'one',20);let attempts=0;
 vi.spyOn(fs,'renameSync').mockImplementation(()=>{attempts++;throw Object.assign(new Error('disk'),{code:'ENOSPC'});});
 try{expect(()=>ledger.start('one',call)).toThrow('disk');expect(attempts).toBe(1);expect(fs.existsSync(journal+'.tmp')).toBe(true);}finally{ledger.close();}
});
it('keeps metadata requests inside the same cap and rejects unpriced alternate hosts',()=>{
 const {db,journal}=setup(),ledger=new PairedBudget(db,journal,'metadata',.005);
 try{
  expect(()=>ledger.start('metadata',{provider:'deepseek',endpointHost:'api.deepseek.com',service:'metadata'})).toThrow('Budget cap');
  expect(()=>ledger.start('wrong-host',{...call,provider:'mimo',endpointHost:'proxy.example',model:'mimo-v2.6-flash'})).toThrow('Unpriced');
  expect(ledger.count).toBe(0);expect(ledger.pending).toBe(0);
 }finally{ledger.close();}
});
it('settles the configured MiMo development arm using its own official rates without changing prior charges',()=>{
 const {db,journal}=setup(),ledger=new PairedBudget(db,journal,'model-comparison',1);
 try{
  ledger.start('mimo',{...call,provider:'mimo',endpointHost:'api.xiaomimimo.com',model:'mimo-v2.6-flash',maxTokens:512});
  ledger.finish('mimo',{status:'success',measurement:'provider',providerUsageComplete:true,usage:{inputTokens:1000,outputTokens:100,totalTokens:1100,cacheHitTokens:500,cacheMissTokens:500}});
  const entries=JSON.parse(fs.readFileSync(journal,'utf8'));
  expect(entries[0].held).toBeCloseTo((500*.02+500+100*2)*1.1e-6,10);
  expect(entries[0].held).toBeLessThanOrEqual(entries[0].upper);expect(ledger.pending).toBe(0);
 }finally{ledger.close();}
});
