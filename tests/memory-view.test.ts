import {createRequire} from 'node:module';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {describe,it,expect} from 'vitest';
const require=createRequire(import.meta.url);
describe('offline verified memory view',()=>{
 it.each([false,true])('reads provenance including imported branches=%s without replaying historical dialogue',async(imported)=>{
  const {readMemoryBackupView}=require('../desktop/memory-view.cjs');
  const root=mkdtempSync(join(tmpdir(),'sumoer-view-')),storeId=randomUUID(),snapshotId=randomUUID();
  const generation=join(root,'server-memory-backups',storeId,'generations',snapshotId);mkdirSync(generation,{recursive:true});
  try{
   const dbPath=join(generation,'conversations.db'),db=new DatabaseSync(dbPath);
   db.exec('CREATE TABLE app_state(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,segments_json TEXT,playback_json TEXT,created_at TEXT)');
   const record={id:'a',memory:'标题：沟通偏好\n内容：用户喜欢安静地聊天',kind:'preference',subject:'user',world:'real',category:'communication_preference',priority:'P1',evidenceStatus:'direct',lifecycle:'durable',status:'current',sources:[{turnId:1,role:'user',quote:'安静地聊天',original:'我喜欢安静地聊天',sourceVersion:1}],version:1,recordedAt:'2026-10-21T00:00:00Z',metadata:{}};
   db.prepare('INSERT INTO app_state VALUES (?,?)').run('sumoer.memory-ledger.v2',JSON.stringify({schemaVersion:2,records:{a:record},versions:{a:[record]},migratedIds:[]}));
   db.prepare('INSERT INTO turns VALUES (?,?,?,?,?,?,?)').run(1,'s','user','我喜欢安静地聊天',null,null,'2026-10-21T00:00:00Z');
   if(imported){
    db.exec('ALTER TABLE turns ADD COLUMN independent_source_store TEXT;CREATE TABLE independent_store_imports(source_store TEXT,entity TEXT,original_id TEXT,original_json TEXT)');
    db.prepare('INSERT INTO independent_store_imports VALUES (?,?,?,?)').run(storeId,'memory','a',JSON.stringify({record,versions:[record]}));
    db.prepare('INSERT INTO turns VALUES (?,?,?,?,?,?,?,?)').run(2,'old','user','过去的历史原话',null,null,'2026-01-01T00:00:00Z',storeId);
   }
   db.close();
   writeFileSync(join(generation,'persona.md'),'原来的人设');
   const files=['conversations.db','persona.md'].map(name=>{const bytes=readFileSync(join(generation,name));return{name,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};});
   const manifest={schemaVersion:1,storeId,dataIdentity:'0123456789abcdef',snapshotId,revision:'1:persona',files};const bytes=JSON.stringify(manifest);
   writeFileSync(join(generation,'manifest.json'),bytes);writeFileSync(join(generation,'receipt.json'),JSON.stringify({manifestSha256:createHash('sha256').update(bytes).digest('hex')}));
   const before=readFileSync(dbPath);const result=await readMemoryBackupView({userDataRoot:root,generation});
   expect(result.memories[0].record.sources[0].original).toBe('我喜欢安静地聊天');expect(result.versions.a).toHaveLength(imported?2:1);expect(result.persona).toBe('原来的人设');expect(result.history.total).toBe(1);expect(result.history.turns).toHaveLength(1);expect(readFileSync(dbPath)).toEqual(before);
   if(imported)expect(result.versions.a.some((r:any)=>r.sourceStoreId===storeId&&r.title.includes('原电脑历史'))).toBe(true);
   writeFileSync(join(generation,'persona.md'),'坏人设');await expect(readMemoryBackupView({userDataRoot:root,generation})).rejects.toThrow();
  }finally{rmSync(root,{recursive:true,force:true});}
 });
});
