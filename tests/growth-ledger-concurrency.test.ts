import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {describe,it,expect} from 'vitest';
import {ConversationStore} from '../server/store.js';
import {commitLedger,readLedger,LEDGER_KEY} from '../server/memory/evidence.js';

function fixture(run:(first:ConversationStore,second:ConversationStore,db:DatabaseSync)=>void){
 const root=mkdtempSync(join(tmpdir(),'sumoer-ledger-race-')),path=join(root,'data.db');
 const first=new ConversationStore(path),second=new ConversationStore(path),db=new DatabaseSync(path);
 try{run(first,second,db);}finally{db.close();second.close();first.close();rmSync(root,{recursive:true,force:true});}
}

describe('legacy ledger CAS and source revision transactions',()=>{
 it('rejects an old ledger after an atomic source repair and rolls a failed repair back',()=>fixture((first,second)=>{
  first.appendTurn('repair','user','合成修订前');const turn=first.listSessionTurns('repair')[0];
  const oldLedger=readLedger(first),oldSource=first.growth.source(turn.id)!;
  const repaired=readLedger(second);repaired.migratedIds.push('source-repaired');
  second.withIndependentImportTransaction(db=>{
   db.prepare('UPDATE turns SET content=? WHERE id=?').run('合成修订后',turn.id);
   commitLedger(second,repaired,[{key:'memory.source-repair-receipt',value:'committed'}]);
  });
  expect(()=>commitLedger(first,oldLedger,[{key:'memory.stale-source-receipt',value:'forbidden'}])).toThrow('记忆账本版本冲突');
  expect(first.getState('memory.stale-source-receipt')).toBeUndefined();
  expect(first.growth.source(turn.id)?.version).not.toBe(oldSource.version);
  const committedSource=first.growth.source(turn.id),committedLedger=first.readMemoryLedgerSnapshot();
  expect(()=>first.withIndependentImportTransaction(db=>{
   db.prepare('UPDATE turns SET content=? WHERE id=?').run('不得保留的修订',turn.id);
   const pending=readLedger(first);pending.migratedIds.push('rolled-back');
   commitLedger(first,pending,[{key:'memory.aborted-repair',value:'forbidden'}]);
   throw Error('abort source repair');
  })).toThrow('abort source repair');
  expect(second.growth.source(turn.id)).toEqual(committedSource);
  expect(second.readMemoryLedgerSnapshot()).toEqual(committedLedger);
  expect(second.getState('memory.aborted-repair')).toBeUndefined();
 }));

 it('rejects a stale legacy read without receipts and accepts a recomputed read',()=>fixture((first,second)=>{
  const stale=readLedger(first),newer=readLedger(second);newer.migratedIds.push('newer');
  commitLedger(second,newer,[{key:'memory.newer-receipt',value:'committed'}]);
  stale.migratedIds.push('stale');
  expect(()=>commitLedger(first,stale,[{key:'memory.stale-receipt',value:'must-not-write'}])).toThrow('记忆账本版本冲突');
  expect(first.getState('memory.stale-receipt')).toBeUndefined();
  const fresh=readLedger(first);expect(fresh.migratedIds).toEqual(['newer']);fresh.migratedIds.push('recomputed');commitLedger(first,fresh);
  expect(readLedger(second).migratedIds).toEqual(['newer','recomputed']);
 }));

 it('invalidates a corrected source before growth commit while independent legacy CAS remains valid',()=>fixture((first,second,db)=>{
  first.appendTurn('synthetic','user','合成旧来源');const turn=first.listSessionTurns('synthetic')[0];
  const source=first.growth.source(turn.id)!;
  const input={idempotencyKey:'before',kind:'judgment',content:'合成记录',sources:[source],assessment:{decision:{decision:'direct'}}};
  const previous=first.growth.commit(input).record;
  const ledger=readLedger(first);
  db.exec('BEGIN IMMEDIATE');
  try{db.prepare('UPDATE turns SET content=? WHERE id=?').run('合成更正来源',turn.id);db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
  expect(second.growth.get(previous.id)).toBeUndefined();
  expect(second.growth.get(previous.id,{history:true})?.active).toBe(false);
  expect(()=>second.growth.commit({...input,idempotencyKey:'stale-source'})).toThrow('成长来源已变化');
  expect(db.prepare('SELECT COUNT(*) AS n FROM growth_records').get()?.n).toBe(1);
  expect(db.prepare('SELECT COUNT(*) AS n FROM growth_outbox').get()?.n).toBe(1);
  ledger.migratedIds.push('independent-legacy-change');commitLedger(first,ledger);
  const corrected=second.growth.source(turn.id)!;
  expect(corrected.version).not.toBe(source.version);
  const current=second.growth.commit({...input,idempotencyKey:'corrected',sources:[corrected]}).record;
  expect(current.active).toBe(true);expect(readLedger(second).migratedIds).toEqual(['independent-legacy-change']);
  expect(second.getState(LEDGER_KEY)).toBe(first.getState(LEDGER_KEY));
 }));
});
