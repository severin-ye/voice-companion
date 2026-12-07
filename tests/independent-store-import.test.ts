import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationStore } from '../server/store.js';
import { SumoerMemory } from '../server/memory.js';
import { IndependentStoreImportService } from '../server/independent-store-import.js';
import { appendRecord, deriveRecord, LEDGER_KEY, readLedger, recallEligible } from '../server/memory/evidence.js';

const resources:Array<{store:ConversationStore;path:string}>=[];
afterEach(()=>{for(const r of resources.splice(0)){r.store.close();rmSync(r.path,{recursive:true,force:true});}});
function fixture(){
 const path=mkdtempSync(join(tmpdir(),'sumoer-independent-import-test-')),store=new ConversationStore(join(path,'conversations.db'));resources.push({store,path});
 const memory=new SumoerMemory(store,'unused',{}),service=new IndependentStoreImportService(store,memory);
 const source={storeId:randomUUID(),dataIdentity:'0123456789abcdef'};
 const turn={id:1,session_id:'old',role:'user' as const,content:'我长期喜欢红茶。',created_at:'2026-01-01T00:00:00Z',segments_json:'[{"type":"text","text":"原话"}]',playback_json:'{"interrupted":false,"spokenPrefix":"原话"}',operation_id:'old-operation'};
 const sources=[{turnId:1,sessionId:'old',role:'user' as const,quote:turn.content,original:turn.content,sourceVersion:1,at:turn.created_at}];
 const record={...deriveRecord(randomUUID(),'## 饮茶\n\n用户长期喜欢红茶。','fact',{sources,evidence:[turn.content],contextTurns:[{id:1,sessionId:'old',role:'user',content:turn.content,createdAt:turn.created_at}]}),version:3};
 const body=(extra:Record<string,unknown>={})=>({schemaVersion:1,source,turns:[turn],memories:[{record,versions:[record]}],apply:true,...extra});
 return {store,memory,service,source,turn,record,body};
}
describe('independent store history import',()=>{
 it('previews without mutation, preserves raw columns, remaps integer collisions and replays after restart',async()=>{
  const f=fixture();f.store.withIndependentImportTransaction(db=>db.prepare("INSERT INTO turns(id,session_id,role,content) VALUES (1,'cloud','user','当前云端')").run());
  const revision=f.store.memoryBackupRevision();const preview=await f.service.run(f.body({apply:false}));expect(preview.turnMap['1']).toBe(2);expect(f.store.memoryBackupRevision()).toBe(revision);
  expect(f.store.independentMemoryBranches(f.record.id)).toEqual([]);
  const first=await f.service.run(f.body());expect(first.memories[0].status).toBe('candidate');expect(f.store.memoryBackupRevision()).not.toBe(revision);
  const rows=f.store.withIndependentImportTransaction(db=>db.prepare('SELECT * FROM turns ORDER BY id').all());
  expect(rows).toHaveLength(2);expect(rows[0].content).toBe('当前云端');expect(rows[1]).toMatchObject({segments_json:f.turn.segments_json,playback_json:f.turn.playback_json});
  expect(await new IndependentStoreImportService(f.store,f.memory).run(f.body())).toMatchObject({replayed:true,turnMap:{'1':2}});
  expect(readLedger(f.store).records[f.record.id].sources[0].turnId).toBe(2);
 });
 it('deduplicates JSON property reorder, rejects same source ID with changed content atomically',async()=>{
  const f=fixture();await f.service.run(f.body());
  const reordered={...f.turn,playback_json:'{"spokenPrefix":"原话","interrupted":false}'};
  await f.service.run(f.body({turns:[reordered]}));
  expect(f.store.withIndependentImportTransaction(db=>db.prepare('SELECT COUNT(*) AS n FROM turns').get())!.n).toBe(1);
  const revision=f.store.memoryBackupRevision();
  await expect(f.service.run(f.body({turns:[{...f.turn,id:2,content:'新原话'},{...f.turn,content:'改写原件'}]}))).rejects.toThrow('来源原始ID内容冲突');
  expect(f.store.memoryBackupRevision()).toBe(revision);
  expect(f.store.withIndependentImportTransaction(db=>db.prepare('SELECT COUNT(*) AS n FROM turns').get())!.n).toBe(1);
 });
 it('keeps newly inserted historical turns out of current chat and cursor timeline while retaining source access',async()=>{
  const f=fixture();f.store.appendTurn('current','user','当前现场原话');const before=f.store.listTurnsPage();
  await f.service.run(f.body());
  expect(f.store.listTurnsPage()).toEqual(before);expect(f.store.listTurns()).toEqual(before);
  expect(f.store.listContextTurns('current').map(t=>t.content)).toEqual(['当前现场原话']);
  expect(f.store.listContextTurns('old')).toEqual(before);
  expect(f.store.listSessionTurns('old')[0].content).toBe(f.turn.content);
  expect(f.store.countTimelineTurns()).toBe(1);expect(f.store.countTurns()).toBe(2);
  // Existing cloud originals mapped by import remain in the visible timeline.
  const source2={...f.source,storeId:randomUUID()};await f.service.run(f.body({source:source2,turns:[{...f.turn,id:5,session_id:'current',content:'当前现场原话',created_at:before[0].createdAt,segments_json:null,playback_json:null}],memories:[]}));
  expect(f.store.listTurnsPage()).toEqual(before);
 });
 it('keeps cloud current and tombstones, recognizes ancestor and actual forks independently of metadata',async()=>{
  const f=fixture();const ledger=readLedger(f.store);appendRecord(ledger,{...f.record,memory:'## 饮茶\n\n用户长期喜欢红茶。'});appendRecord(ledger,{...f.record,memory:'## 饮茶\n\n用户现在长期喜欢绿茶。'});f.store.setState(LEDGER_KEY,JSON.stringify(ledger));
  const result=await f.service.run(f.body());expect(result.memories[0].status).toBe('ancestor');expect(readLedger(f.store).records[f.record.id].memory).toContain('绿茶');
  const other={...f.record,memory:'## 饮茶\n\n用户喜欢白茶。'};
  const fork=await f.service.run(f.body({source:{...f.source,storeId:randomUUID()},memories:[{record:other,versions:[other]}]}));expect(fork.conflicts).toHaveLength(1);
  const retracted=readLedger(f.store);appendRecord(retracted,{...retracted.records[f.record.id],status:'retracted'});f.store.setState(LEDGER_KEY,JSON.stringify(retracted));
  const deleted=await f.service.run(f.body({source:{...f.source,storeId:randomUUID()}}));expect(deleted.memories[0].status).toBe('cloud_retracted');expect(readLedger(f.store).records[f.record.id].status).toBe('retracted');
 });
 it('exposes immutable complete source versions plus canonical and indexed history, with no normal candidate recall',async()=>{
  const f=fixture(),old={...f.record,version:1,memory:'## 旧偏好\n\n用户曾喜欢茶。'};
  await f.service.run(f.body({memories:[{record:f.record,versions:[old,f.record]}]}));
  const record=readLedger(f.store).records[f.record.id];expect(recallEligible({...record.metadata,...record})).toBe(false);
  expect((await f.memory.list()).find(r=>r.id===f.record.id)?.record?.status).toBe('candidate');
  const history=await f.memory.history(f.record.id);expect(history.filter(r=>r.branch==='source').map(r=>r.originalVersion)).toEqual([1,3]);expect(history.some(r=>r.branch==='canonical')).toBe(true);
  const indexed=new SumoerMemory(f.store,'unused',{}, {memory:{history:vi.fn(async()=>[{id:'vector-version',event:'ADD',new_memory:'## 索引\n\n原文'}])} as any});
  expect((await indexed.history(f.record.id)).filter(r=>r.branch==='source')).toHaveLength(2);
 });
 it('rejects owner fields, invalid evidence and rolls back SQL plus states after persistence failure',async()=>{
  const f=fixture();await expect(f.service.run(f.body({ownerPrompt:{locked:false}}))).rejects.toThrow();
  await expect(f.service.run(f.body({memories:[{record:{...f.record,metadata:{ownerKey:'bad'}},versions:[{...f.record,metadata:{ownerKey:'bad'}}]}]}))).rejects.toThrow('所有者');
  await expect(f.service.run(f.body({turns:[]}))).rejects.toThrow('原话引用未验证');
  const original=f.store.setState.bind(f.store);const revision=f.store.memoryBackupRevision();
  vi.spyOn(f.store,'setState').mockImplementation((key,value)=>{if(key===LEDGER_KEY)throw Error('disk fault');original(key,value);});
  await expect(f.service.run(f.body())).rejects.toThrow('disk fault');
  expect(f.store.memoryBackupRevision()).toBe(revision);expect(f.store.independentMemoryBranches(f.record.id)).toHaveLength(0);
  expect(f.store.withIndependentImportTransaction(db=>db.prepare('SELECT COUNT(*) AS n FROM turns').get())!.n).toBe(0);
 });
 it.each([['supported',false],['replace',false],['supported',true],['replace',true]] as const)('source-plan %s recovers after archived-ledger progress failure=%s',async(verdict,crash)=>{
  const f=fixture();await f.service.run(f.body());const cards=new Map<string,any>();
  const backend={get:vi.fn(async(id:string)=>cards.get(id)),getAll:vi.fn(async()=>({results:[...cards.values()]})),search:vi.fn(async()=>({results:[...cards.values()]})),add:vi.fn(async(memory:string,{metadata}:any)=>{const id=randomUUID();cards.set(id,{id,memory,metadata});return {results:[{id}]};}),update:vi.fn(),delete:vi.fn()};
  const compilation={claims:[{memory:'用户长期喜欢红茶。',kind:'fact',evidence:[f.turn.content],semantics:{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'}}],dispositions:[{id:f.record.id,verdict,claimIndexes:[0],reason:'完整原话支持'}],questions:[]};
  const complete=vi.fn(async(input:any)=>({provider:'deepseek' as const,text:input.system.includes('原话驱动的记忆编译器')?JSON.stringify(compilation):JSON.stringify({allow:true,reason:'通过'})}));
  const memory=new SumoerMemory(f.store,'unused',{}, {memory:backend as any,completeChat:complete});
  const plan=await memory.planSourceRepair({ids:[f.record.id],sessionIds:['old']});
  if(crash){const save=f.store.setState.bind(f.store);let archived=false,failed=false;
   vi.spyOn(f.store,'setState').mockImplementation((key,value)=>{
    if(key===LEDGER_KEY&&JSON.parse(value).records[f.record.id]?.status==='superseded')archived=true;
    if(archived&&!failed&&key.startsWith('mem0.source-plan.v1.')){failed=true;throw Error('progress persistence interrupted');}
    save(key,value);
   });
   await expect(memory.applySourceRepair(plan.id)).rejects.toThrow('progress persistence interrupted');
   expect(readLedger(f.store).versions[f.record.id]).toHaveLength(2);
  }
  const result=await memory.applySourceRepair(plan.id);
  const projected=result.claimIds['0'];expect(projected).toBeTruthy();expect(projected).not.toBe(f.record.id);
  expect(readLedger(f.store).records[f.record.id].status).toBe('superseded');expect(readLedger(f.store).records[projected].status).toBe('current');
  expect(result.questions).toEqual([]);
  expect(readLedger(f.store).versions[f.record.id]).toHaveLength(2);
  expect(await memory.applySourceRepair(plan.id)).toEqual(result);
  expect(f.store.independentMemoryBranches(f.record.id)[0].original.record).toEqual(f.record);
  expect(backend.update).not.toHaveBeenCalled();expect(backend.add).toHaveBeenCalledTimes(1);
 });
});
