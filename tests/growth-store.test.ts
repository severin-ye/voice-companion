import {describe,it,expect} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ConversationStore} from '../server/store.js';

function fixture(run:(store:ConversationStore,db:DatabaseSync,path:string)=>void){
 const dir=mkdtempSync(join(tmpdir(),'growth-'));const path=join(dir,'test.db');
 const store=new ConversationStore(path);const db=new DatabaseSync(path);
 try{run(store,db,path);}finally{db.close();store.close();rmSync(dir,{recursive:true,force:true});}
}
describe('growth SQLite authority',()=>{
 it('retains tentative assessments only in history and includes all rows in replay',()=>fixture((store,db)=>{
  store.appendTurn('s','user','原话');const source=store.growth.source(store.listSessionTurns('s')[0].id)!;
  const tentative=store.growth.commit({idempotencyKey:'tentative',kind:'judgment',content:'推测',sources:[source],assessment:{decision:{decision:'tentative'}}}).record;
  expect(tentative.active).toBe(false);expect(store.growth.list()).toEqual([]);expect(store.growth.get(tentative.id,{history:true})).toBeDefined();
  const input={kind:'judgment',content:'原话',sources:[source],assessment:{decision:{decision:'direct'}}};
  const statement=db.prepare('INSERT INTO growth_records(id,idempotency_key,input_hash,body_json) VALUES (?,?,?,?)');
  db.exec('BEGIN');try{for(let i=0;i<1002;i++)statement.run('g'+i,'k'+i,'h',JSON.stringify({...input,idempotencyKey:'k'+i}));db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
  expect(store.growth.list({limit:2})).toHaveLength(2);expect(store.growth.replay().records).toHaveLength(1002);
 }));
 it('queues only newly paired operation turns and bounds failure retries',()=>fixture((store,db,path)=>{
  store.appendTurn('s','user','一',undefined,undefined,'op');
  store.appendTurn('s','user','插入的下一句',undefined,undefined,'other');
  store.appendTurn('s','assistant','答一',undefined,undefined,'op');
  store.appendTurn('s','assistant','无对应用户',undefined,undefined,'unpaired');
  const turns=store.listSessionTurns('s');
  expect(store.growth.source(turns[2].id)?.rootId).toBe('turn:'+turns[0].id);
  const pending=store.growth.nextPending()!;
  expect(pending).toMatchObject({turnId:turns[2].id,userTurnId:turns[0].id,attempts:1});
  expect(store.growth.nextPending()).toBeUndefined();
  store.growth.finishPending(pending.turnId,'failed',Date.now()+100000);
  expect(store.growth.nextPending()).toBeUndefined();
  db.prepare('UPDATE growth_ingestion_queue SET retry_at=0').run();
  expect(store.growth.nextPending()?.attempts).toBe(2);
  store.growth.finishPending(pending.turnId,'failed',0);expect(store.growth.nextPending()).toBeUndefined();
  // Reopening must not queue historical rows absent from the new trigger's queue.
  db.prepare('DELETE FROM growth_ingestion_queue').run();
  const reopened=new ConversationStore(path);try{expect(reopened.growth.nextPending()).toBeUndefined();}finally{reopened.close();}
 }));
 it('rolls CAS side effects back with its enclosing import transaction',()=>fixture(store=>{
  const snapshot=store.readMemoryLedgerSnapshot();
  expect(()=>store.withIndependentImportTransaction(()=>{
   store.commitMemoryLedger(snapshot.revision,'temporary',[{key:'memory.growth-checkpoint','value':'x'}]);
   throw Error('abort import');
  })).toThrow('abort import');
  expect(store.readMemoryLedgerSnapshot()).toEqual(snapshot);
  expect(store.getState('memory.growth-checkpoint')).toBeUndefined();
 }));
 it('binds sources to actual role/session/content/version and deduplicates shared roots',()=>fixture(store=>{
  store.appendTurn('s','user','我不愿公开这封信');store.appendTurn('s','assistant','我会先问你');
  const sources=store.listSessionTurns('s').map(t=>store.growth.source(t.id)!);
  const input={idempotencyKey:'one',kind:'judgment',content:'公开信前先问',sources,assessment:{decision:{decision:'independent_support'}}};
  const first=store.growth.commit(input);
  expect(first.record.roots).toHaveLength(1);expect(store.growth.commit(input).created).toBe(false);
  expect(()=>store.growth.commit({...input,content:'另一条'})).toThrow();
  for(const patch of [{role:'assistant'},{sessionId:'other'},{content:'伪造'},{version:'2'},{rootId:'fake'}]){
   expect(()=>store.growth.commit({...input,idempotencyKey:JSON.stringify(patch),sources:[{...sources[0],...patch} as typeof sources[0]]})).toThrow();
  }
 }));
 it('immediately drops corrected/deleted sources, preserves independent support and audit',()=>fixture((store,db)=>{
  store.appendTurn('s','user','发');store.appendTurn('s','user','别公开');
  const [a,b]=store.listSessionTurns('s').map(t=>store.growth.source(t.id)!);
  const save=(key:string,source:typeof a)=>store.growth.commit({idempotencyKey:key,kind:'judgment',content:key,sources:[source],assessment:{decision:{decision:'direct'}}}).record;
  const old=save('a',a);save('b',b);
  db.prepare('UPDATE turns SET content=? WHERE id=?').run('别发',a.turnId);
  expect(store.growth.get(old.id)).toBeUndefined();expect(store.growth.get(old.id,{history:true})?.active).toBe(false);
  expect(store.growth.list().map(r=>r.content)).toEqual(['b']);
  db.prepare('DELETE FROM turns WHERE id=?').run(b.turnId);expect(store.growth.list()).toEqual([]);
 }));
 it('keeps revision history and deterministic replay through restart',()=>fixture((store,_db,path)=>{
  store.appendTurn('s','user','别公开');const source=store.growth.source(store.listSessionTurns('s')[0].id)!;
  const input={idempotencyKey:'a',kind:'judgment',content:'先问',sources:[source],assessment:{decision:{decision:'direct'}}};
  const a=store.growth.commit(input).record;
  const b=store.growth.commit({...input,idempotencyKey:'b',content:'绝不公开',supersedes:a.id}).record;
  expect(store.growth.list().map(r=>r.id)).toEqual([b.id]);expect(store.growth.get(a.id,{history:true})?.active).toBe(false);
  const next=new ConversationStore(path);try{expect(next.growth.replay()).toEqual(store.growth.replay());}finally{next.close();}
 }));
 it('cannot use unplayed output or stale ASR confirmation; partial playback uses only prefix',()=>fixture(store=>{
  store.appendTurn('s','user','说吧');store.appendTurn('s','assistant','前半后半',undefined,{interrupted:true,incomplete:true,spokenPrefix:'前半'});
  const t=store.listSessionTurns('s')[1],source=store.growth.source(t.id)!;
  expect(source.content).toBe('前半');expect(source.delivery).toBe('partial');
  const item=store.growth.commit({idempotencyKey:'a',kind:'judgment',content:'前半',sources:[source],assessment:{decision:{decision:'direct'}}}).record;
  store.setState('memory.asr-confirmations.v1.'+t.id,'[]');expect(store.growth.get(item.id)).toBeUndefined();
  store.appendTurn('s','assistant','没播',undefined,{interrupted:true,incomplete:true,spokenPrefix:''});
  expect(store.growth.source(store.listSessionTurns('s')[2].id)).toBeUndefined();
 }));
 it('detects legacy ledger writes before stale CAS and preserves owner',()=>fixture(store=>{
  store.setState('sumoer.owner-prompt.v1','locked-original');
  const a=store.readMemoryLedgerSnapshot();store.setState('sumoer.memory-ledger.v2','newer');
  expect(()=>store.commitMemoryLedger(a.revision,'stale')).toThrow('记忆账本版本冲突');
  const b=store.readMemoryLedgerSnapshot();store.commitMemoryLedger(b.revision,'latest');
  expect(store.readMemoryLedgerSnapshot().value).toBe('latest');expect(store.getState('sumoer.owner-prompt.v1')).toBe('locked-original');
 }));
});
