import {AsyncLocalStorage} from 'node:async_hooks';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {heldStateDigests} from './held-state.js';

const LEDGER_KEY='sumoer.memory-ledger.v2';
const DATES_KEY='memory.list-dates.v1';

/** Private operator hold list. This does not modify or unlock owner configuration. */
export class MemoryProtection {
 private readonly ids:ReadonlySet<string>;
 private readonly manual=new AsyncLocalStorage<string>();
 constructor(env:NodeJS.ProcessEnv){
  const path=env.SUMOER_MEMORY_HOLD_IDS_FILE;
  if(path===undefined){this.ids=new Set();return;}
  try{
   if(!path.trim())throw Error('empty path');
   const parsed:unknown=JSON.parse(readFileSync(path,'utf8'));
   const ids=Array.isArray(parsed)?parsed:(parsed&&typeof parsed==='object'?(parsed as {ids?:unknown}).ids:undefined);
   if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||!id.trim()||id!==id.trim())||new Set(ids).size!==ids.length)throw Error('invalid ids');
   this.ids=new Set(ids);
  }catch{throw Error('受保护记忆配置无法读取或无效，已停止启动');}
 }
 get count(){return this.ids.size;}
 isHeld(id:string){return this.ids.has(id);}
 private blocked(id:string){return this.isHeld(id)&&this.manual.getStore()!==id;}
 assertWritable(id:string){if(this.blocked(id))throw Error('受保护记忆保持原文与版本，自动修改未执行');}
 /** Only authenticated direct card CRUD calls this; chat saves never receive this scope. */
 withManualEdit<T>(id:string,action:()=>T):T{return this.manual.run(id,action);}
 protectStore<T extends {getState(key:string):string|undefined;setState(key:string,value:string):unknown;clearState(key:string,value:string):unknown}>(store:T):T{
  if(!this.count)return store;
  type Snapshot={hash:string;digests:Map<string,string>};
  const snapshots=new Map<string,Snapshot>();
  const snapshot=(key:string,raw:string|undefined):Snapshot=>{
   const hash=createHash('sha256').update(raw===undefined?'missing:':'value:').update(raw??'').digest('hex');
   const cached=snapshots.get(key);if(cached?.hash===hash)return cached;
   try{return {hash,digests:heldStateDigests(raw===undefined?'{}':raw,this.ids,key===LEDGER_KEY?'ledger':'dates')};}
   catch{throw Error('受保护记忆状态无法核对，自动修改未执行');}
  };
  const check=(key:string,next?:string)=>{
   if(!this.count||(key!==LEDGER_KEY&&key!==DATES_KEY))return;
   const prior=store.getState(key);
   if(prior===next)return;
   const before=snapshot(key,prior);snapshots.set(key,before);
   const after=snapshot(key,next);
   for(const id of this.ids){
    if(!this.blocked(id))continue;
    if(before.digests.get(id)!==after.digests.get(id))this.assertWritable(id);
   }
   return ()=>snapshots.set(key,after);
  };
  return new Proxy(store,{get:(target,key,receiver)=>{
   if(key==='setState')return(stateKey:string,value:string)=>{const commit=check(stateKey,value);const result=target.setState(stateKey,value);commit?.();return result;};
   if(key==='clearState')return(stateKey:string,value:string)=>{const commit=check(stateKey);const result=target.clearState(stateKey,value);if(result!==false)commit?.();return result;};
   if(key==='claimState')return(stateKey:string,value:string)=>{const commit=check(stateKey,value);const result=Reflect.apply(Reflect.get(target,key,target) as Function,target,[stateKey,value]);if(result!==false)commit?.();return result;};
   if(key==='setStatesAtomic')return(entries:Array<{key:string;value:string}>,...args:unknown[])=>{
    // Validate the whole batch before its transaction, logs or any earlier entry.
    const commits=entries.map(entry=>check(entry.key,entry.value));
    const result=Reflect.apply(Reflect.get(target,key,target) as Function,target,[entries,...args]);
    for(const commit of commits)commit?.();return result;
   };
   return Reflect.get(target,key,receiver);
  }});
 }
 protectBackend<T extends object>(backend:T):T{
  if(!this.count)return backend;
  return new Proxy(backend,{get:(target,key)=>{
   const value=Reflect.get(target,key,target);
   if(typeof value!=='function')return value;
   if(key==='update'||key==='delete')return(id:string,...args:unknown[])=>{this.assertWritable(id);return Reflect.apply(value,target,[id,...args]);};
   if(key==='deleteAll'||key==='reset')return(...args:unknown[])=>{if(this.count)throw Error('受保护记忆存在，禁止整库删除');return Reflect.apply(value,target,args);};
   return value.bind(target);
  }});
 }
}
