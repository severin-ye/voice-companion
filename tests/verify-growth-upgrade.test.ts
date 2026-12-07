import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {it,expect} from 'vitest';
import {verifyGrowthUpgrade} from '../scripts/verify-growth-upgrade.js';

it('preserves a pre-growth fixture with legacy ledger histories and locked owner row without writing the source',async()=>{
 const root=mkdtempSync(join(tmpdir(),'sumoer-upgrade-fixture-')),source=join(root,'old.db'),persona=join(root,'persona.md');
 const db=new DatabaseSync(source);
 db.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL,role TEXT NOT NULL,content TEXT NOT NULL,playback_json TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
 CREATE TABLE app_state(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);`);
 db.prepare('INSERT INTO turns(session_id,role,content) VALUES(?,?,?)').run('fixture','user','合成偏好');
 db.prepare('INSERT INTO turns(session_id,role,content) VALUES(?,?,?)').run('fixture','assistant','合成回应');
 const first={id:'fixture-id',memory:'合成记忆一',version:1,metadata:{},sources:[],kind:'fact',subject:'user',world:'real',category:'stable_fact',priority:'P2',evidenceStatus:'legacy',lifecycle:'durable',status:'current',recordedAt:'2026-10-01T00:00:00Z'};
 const second={...first,memory:'合成记忆二',version:2};
 db.prepare('INSERT INTO app_state(key,value) VALUES(?,?)').run('sumoer.memory-ledger.v2',JSON.stringify({schemaVersion:2,records:{'fixture-id':second},versions:{'fixture-id':[first,second]},migratedIds:['fixture-id']}));
 db.prepare('INSERT INTO app_state(key,value) VALUES(?,?)').run('sumoer.owner-prompt.v1',JSON.stringify({locked:true,content:'合成设置',ownerHash:'synthetic-not-a-credential'}));
 db.close();writeFileSync(persona,'合成人设');const before=readFileSync(source);
 try{
  const result=await verifyGrowthUpgrade(source,persona);
  expect(result).toMatchObject({turns:2,ledgerIds:1,ledgerVersions:2,ownerRows:1,turnsEqual:true,ledgerEqual:true,ownerRowEqual:true,personaEqual:true,openedAndReopened:true,sourceOpenedReadOnly:true});
  expect(readFileSync(source)).toEqual(before);
 }finally{rmSync(root,{recursive:true,force:true});}
});
