import {expect,it} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {DatabaseSync} from 'node:sqlite';
import {gunzipSync} from 'node:zlib';import {createHash} from 'node:crypto';
import {ConversationStore} from '../server/store.js';import {MemorySnapshotService} from '../server/memory-snapshot.js';
import {reviewVoiceRecognition,readRecognitionEvidence} from '../server/asr-evidence.js';

it('the real snapshot worker retains original audio, pending state, confirmation history and locked owner through restore',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'asr-snapshot-'));const store=new ConversationStore(join(dir,'conversations.db'));let restored:ConversationStore|undefined;let snapshot:Awaited<ReturnType<MemorySnapshotService['create']>>|undefined;
 try{
  for(const name of ['mem0-vectors.db','mem0-vectors_entities.db','mem0-history.db']){const db=new DatabaseSync(join(dir,name));db.exec('CREATE TABLE preserved(id INTEGER PRIMARY KEY)');db.close();}
  writeFileSync(join(dir,'persona.md'),'既有人设');const owner=JSON.stringify({locked:true,text:'受保护的本人设定',ownerHash:'fixture-only'});store.setState('sumoer.owner-prompt.v1',owner);
  const review=await reviewVoiceRecognition({rawText:'我的老师叫岑砚舟。',pcm:Buffer.from([1,2,3,4]),sessionId:'s',hints:{},analyze:async()=>'{"spans":[{"text":"岑砚舟","kind":"name"}]}',recognize:async()=> '我的老师叫岑砚舟。'});
  store.appendVoiceTurn('s',review.rawText,'r',review);const original=store.listSessionTurns('s')[0];const history=JSON.stringify([{targetTurnId:original.id,answerOriginal:'fixture-confirmation',terms:['岑砚舟']}]);store.setState('memory.asr-confirmations.v1.'+original.id,history);
  const backups=new MemorySnapshotService({store,dataDir:dir,personaPath:join(dir,'persona.md'),storeId:'fixture-store',dataIdentity:'fixture-data',appVersion:'15.4.0',env:{},memoryAvailable:true,tempRoot:dir,withSnapshotBarrier:async fn=>fn()});snapshot=await backups.create();const all=gunzipSync(readFileSync(snapshot.path));const size=all.readUInt32BE(0),manifest=JSON.parse(all.subarray(4,4+size).toString());let offset=4+size;const destination=join(dir,'restored');mkdirSync(destination);
  for(const file of manifest.files){const bytes=all.subarray(offset,offset+file.size);expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);writeFileSync(join(destination,file.name),bytes);offset+=file.size;}
  expect(offset).toBe(all.length);restored=new ConversationStore(join(destination,'conversations.db'));const turn=restored.listSessionTurns('s')[0];expect(turn).toEqual(original);expect(readRecognitionEvidence(restored,turn)).toEqual(review);expect(restored.getState('memory.asr-confirmations.v1.'+original.id)).toBe(history);expect(restored.getState('sumoer.owner-prompt.v1')).toBe(owner);
 } finally {restored?.close();await snapshot?.dispose();store.close();rmSync(dir,{recursive:true,force:true});}
});
