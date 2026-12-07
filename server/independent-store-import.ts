import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import type { ConversationStore } from './store.js';
import type { SumoerMemory } from './memory.js';
import { appendRecord, commitLedger, readLedger, type MemoryRecord, type MemorySource } from './memory/evidence.js';
import { createMemoryFingerprint, normalizeMemoryIdentity, parseMemoryCardText } from './memory/cards.js';

const nullableText=z.string().max(100000).nullable().optional();
const turnSchema=z.object({id:z.number().int().positive(),session_id:z.string().min(1).max(160),role:z.enum(['user','assistant']),content:z.string().max(20000),created_at:z.string().min(1).max(100),segments_json:nullableText,playback_json:nullableText,operation_id:nullableText,recognition_json:nullableText}).strict();
const sessionSchema=z.object({session_id:z.string().min(1).max(160),started_at:z.string().max(100),ended_at:nullableText,end_reason:nullableText,dream_status:z.enum(['open','pending','processing','completed','failed']),dreamed_at:nullableText,memory_count:z.number().int().nonnegative(),dream_error:nullableText,memory_receipt_json:nullableText}).strict();
const sourceSchema=z.object({turnId:z.union([z.string().min(1).max(200),z.number().int().positive()]),sessionId:z.string().max(160).optional(),role:z.enum(['user','assistant']),quote:z.string().max(20000),original:z.string().max(20000),sourceVersion:z.number().int().positive(),at:z.string().max(100).optional()}).strict();
const recordSchema=z.object({id:z.string().uuid(),memory:z.string().min(1).max(20000),kind:z.enum(['fact','preference','interaction','rule']),subject:z.string().max(100),world:z.enum(['real','fictional','quoted','hypothetical']),category:z.enum(['stable_fact','communication_preference','current_concern','event','plan','story','rule']),priority:z.enum(['P0','P1','P2','P3']),evidenceStatus:z.enum(['direct','confirmed','inferred','legacy','conflicted']),lifecycle:z.enum(['session','active','durable']),status:z.enum(['candidate','current','superseded','retracted']),sources:z.array(sourceSchema).max(400),version:z.number().int().positive(),recordedAt:z.string().min(1).max(100),validFrom:z.string().optional(),validTo:z.string().optional(),reviewAfter:z.string().optional(),eventId:z.string().optional(),commitmentState:z.enum(['requested','confirmed','planned','completed']).optional(),progress:z.enum(['unknown','in_progress','completed','cancelled','rescheduled','superseded']).optional(),metadata:z.record(z.string(),z.unknown())}).strict();
export const IndependentStoreImportSchema=z.object({schemaVersion:z.literal(1),source:z.object({storeId:z.string().uuid(),dataIdentity:z.string().regex(/^[a-f0-9]{16}$/i)}).strict(),turns:z.array(turnSchema).max(200).default([]),sessions:z.array(sessionSchema).max(200).default([]),memories:z.array(z.object({record:recordSchema,versions:z.array(recordSchema).max(400)}).strict()).max(12).default([]),apply:z.boolean().default(false)}).strict();
type Turn=z.infer<typeof turnSchema>;
export class IndependentStoreImportError extends Error { readonly statusCode=409; readonly code='independent_import_conflict'; }
/** Object key order and JSON formatting are transport details, never a new source identity. */
export function stableImportJson(value:unknown):string {
  if(Array.isArray(value))return '['+value.map(stableImportJson).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+stableImportJson(v)).join(',')+'}';
  return JSON.stringify(value);
}
const hash=(v:unknown)=>createHash('sha256').update(stableImportJson(v)).digest('hex');
function jsonColumn(v:string|null|undefined):unknown { return v==null?null:JSON.parse(v); }
const turnIdentity=(t:Turn)=>[t.session_id,t.role,t.content,t.created_at,jsonColumn(t.segments_json),jsonColumn(t.playback_json)];
const normalizedTurn=(t:Turn)=>{const {recognition_json:_recognition,...original}=t;return {...original,segments_json:jsonColumn(t.segments_json),playback_json:jsonColumn(t.playback_json),operation_id:t.operation_id??null};};
const sameMeaning=(a:MemoryRecord,b:MemoryRecord)=>stableImportJson([normalizeMemoryIdentity(parseMemoryCardText(a.memory).content),a.kind,a.subject,a.world])===stableImportJson([normalizeMemoryIdentity(parseMemoryCardText(b.memory).content),b.kind,b.subject,b.world]);

export class IndependentStoreImportService {
 constructor(private readonly store:ConversationStore,private readonly memory:Pick<SumoerMemory,'withSyncBarrier'>){}
 async run(raw:unknown){
  if(Buffer.byteLength(JSON.stringify(raw)??'')>1000000)throw new Error('独立库导入批次超过1MB');
  const input=IndependentStoreImportSchema.parse(raw);
  if(input.turns.some(t=>t.recognition_json!=null&&t.recognition_json!==''))throw new IndependentStoreImportError('语音证据需完整备份恢复，旧独立导入不支持');
  // These are content/evidence imports; no identity, owner or credential surface exists.
  const rejectSecrets=(v:unknown):void=>{if(!v||typeof v!=='object')return;for(const [k,item]of Object.entries(v)){if(/owner|persona|api.?key|access.?token|secret|password/i.test(k))throw new Error('不接受身份、所有者、人设或凭据字段');rejectSecrets(item);}};
  rejectSecrets(input);
  return this.memory.withSyncBarrier(async()=>this.store.withIndependentImportTransaction(db=>this.execute(db,input)));
 }
 private execute(db:DatabaseSync,input:z.infer<typeof IndependentStoreImportSchema>){
  const {source,apply}=input,batchHash=hash({...input,apply:undefined});
  const sourceKey='mem0.independent-import.v1.identity.'+source.storeId;
  if(this.store.getState(sourceKey)&&this.store.getState(sourceKey)!==source.dataIdentity)throw new IndependentStoreImportError('来源数据身份冲突');
  const saved=db.prepare('SELECT receipt_json FROM independent_store_import_receipts WHERE batch_hash=?').get(batchHash);
  if(saved)return {...JSON.parse(String(saved.receipt_json)),replayed:true,applied:apply};
  const ledger=readLedger(this.store), turnMap:Record<string,number>={}, results:Array<{id:string;status:string;cloudVersion?:number;sourceVersion:number}>=[];
  const pending:Array<()=>void>=[];let insertedTurns=0;
  const existing=(entity:string,id:string)=>db.prepare('SELECT * FROM independent_store_imports WHERE source_store=? AND entity=? AND original_id=?').get(source.storeId,entity,id);
  const archive=(entity:string,id:string,original:unknown,cloudId?:string,identity:unknown=original)=>{
   const contentHash=hash([source.dataIdentity,identity]), prior=existing(entity,id);
   if(prior&&prior.content_hash!==contentHash)throw new IndependentStoreImportError(`来源原始ID内容冲突：${entity}:${id}`);
   if(!prior)pending.push(()=>{db.prepare('INSERT INTO independent_store_imports VALUES (?,?,?,?,?,?)').run(source.storeId,entity,id,contentHash,JSON.stringify(original),cloudId??null);
    this.store.setState(`mem0.independent-import.v1.${source.storeId}.${entity}.${id}`,JSON.stringify({source,contentHash,original,cloudId}));});
   return prior;
  };
  const seen=new Set<string>();const unique=(kind:string,id:string)=>{const key=kind+':'+id;if(seen.has(key))throw new Error('批内原始ID重复：'+key);seen.add(key);};
  for(const session of input.sessions){unique('session',session.session_id);archive('session',session.session_id,session);
   // Imported conversations are evidence history, never newly queued dream jobs.
   pending.push(()=>db.prepare("INSERT OR IGNORE INTO conversation_sessions(session_id,started_at,ended_at,end_reason,dream_status,dreamed_at,memory_count) VALUES (?,?,?,?, 'completed',?,?)").run(session.session_id,session.started_at,session.ended_at??session.started_at,session.end_reason??'legacy',session.dreamed_at??null,session.memory_count));
  }
  let nextId=Number(db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM turns').get()!.id);
  const known=new Map<string,number>();
  for(const turn of input.turns){
   unique('turn',String(turn.id));const original=normalizedTurn(turn),prior=existing('turn',String(turn.id));
   if(prior&&prior.content_hash!==hash([source.dataIdentity,original]))throw new IndependentStoreImportError('来源原始ID内容冲突：turn:'+turn.id);
   const identity=hash(turnIdentity(turn));let cloudId=prior?.cloud_id?Number(prior.cloud_id):known.get(identity);
   if(prior?.cloud_id){const actual=db.prepare('SELECT * FROM turns WHERE id=?').get(Number(prior.cloud_id));
    if(!actual||hash(turnIdentity(actual as unknown as Turn))!==identity)throw new IndependentStoreImportError('已映射云端原话已变化或缺失：'+turn.id);}
   if(!cloudId){const candidates=db.prepare('SELECT * FROM turns WHERE session_id=? AND role=? AND content=? AND created_at=?').all(turn.session_id,turn.role,turn.content,turn.created_at);
    const found=candidates.find(row=>hash(turnIdentity(row as unknown as Turn))===identity);cloudId=found?Number(found.id):undefined;
   }
   if(!cloudId){cloudId=++nextId;insertedTurns++;
    const id=cloudId;
    pending.push(()=>{db.prepare("INSERT OR IGNORE INTO conversation_sessions(session_id,started_at,ended_at,end_reason,dream_status) VALUES (?,?,?,'legacy','completed')").run(turn.session_id,turn.created_at,turn.created_at);
     db.prepare('INSERT INTO turns(id,session_id,role,content,created_at,segments_json,playback_json,operation_id,independent_source_store) VALUES (?,?,?,?,?,?,?,?,?)').run(id,turn.session_id,turn.role,turn.content,turn.created_at,turn.segments_json??null,turn.playback_json??null,null,source.storeId);});
   }
   archive('turn',String(turn.id),turn,String(cloudId),original);known.set(identity,cloudId);turnMap[String(turn.id)]=cloudId;
  }
  const resolveTurn=(id:number|string,role:string,content:string,sessionId?:string,at?:string):{id:number|string;sessionId?:string}=>{
   const supplied=input.turns.find(t=>String(t.id)===String(id));
   const prior=existing('turn',String(id));const original=supplied??(prior?JSON.parse(String(prior.original_json)) as Turn:undefined);
   if(!original||original.content!==content||original.role!==role||sessionId&&sessionId!==original.session_id||at&&at!==original.created_at)throw new Error('原话引用未验证：'+String(id));
   const cloudId=turnMap[String(id)]??Number(prior?.cloud_id);if(!Number.isSafeInteger(cloudId)||cloudId<1)throw new Error('原话映射缺失');
   if(!supplied){const actual=db.prepare('SELECT * FROM turns WHERE id=?').get(cloudId);if(!actual||hash(turnIdentity(actual as unknown as Turn))!==hash(turnIdentity(original)))throw new IndependentStoreImportError('已映射云端原话已变化或缺失：'+id);}
   return {id:cloudId,sessionId:original.session_id};
  };
  for(const bundle of input.memories){
   const record=bundle.record as MemoryRecord;unique('memory',record.id);
   if(bundle.versions.some(v=>v.id!==record.id)||!bundle.versions.some(v=>stableImportJson(v)===stableImportJson(record)))throw new Error('完整来源版本缺少当前原件或ID不一致');
   if(new Set(bundle.versions.map(v=>v.version)).size!==bundle.versions.length)throw new Error('来源版本号重复');
   archive('memory',record.id,bundle,record.id);
   const current=ledger.records[record.id];let status:string;
   if(current){status=current.status==='retracted'?'cloud_retracted':sameMeaning(current,record)?'same':(ledger.versions[record.id]||[]).some(v=>sameMeaning(v,record))?'ancestor':'conflict';}
   else if(record.status==='retracted'||record.status==='superseded'||this.store.getState('mem0.card.deleted.v1.'+createMemoryFingerprint(record.memory))||Object.values(ledger.records).some(v=>v.status==='retracted'&&[v,...ledger.versions[v.id]||[]].some(old=>normalizeMemoryIdentity(parseMemoryCardText(old.memory).content)===normalizeMemoryIdentity(parseMemoryCardText(record.memory).content))))status='retracted_blocked';
   else {
    const mapSource=(s:MemorySource)=>{if(!s.quote||!s.original.includes(s.quote))throw new Error('证据引文不在原话中');const ref=resolveTurn(s.turnId,s.role,s.original,s.sessionId,s.at);return {...s,turnId:ref.id,sessionId:ref.sessionId};};
    if(!record.sources.length)throw new Error('新候选缺少完整原话证据');
    const sources=record.sources.map(mapSource);
    const contexts=Array.isArray(record.metadata.contextTurns)?record.metadata.contextTurns.map((value:any)=>{if(!value||typeof value.content!=='string'||!['user','assistant'].includes(value.role))throw new Error('上下文原话无效');const ref=resolveTurn(value.id,value.role,value.content,value.sessionId,value.createdAt);return {...value,...ref};}):[];
    // metadata.sources is independently validated; arbitrary source metadata is archived only.
    if(Array.isArray(record.metadata.sources))record.metadata.sources.forEach(value=>mapSource(sourceSchema.parse(value)));
    const candidate:MemoryRecord={...record,version:0,status:'candidate',sources,recordedAt:new Date().toISOString(),metadata:{source:'independent-store-import',sourceStoreId:source.storeId,originalVersion:record.version,status:'candidate',sources,contextTurns:contexts,evidence:sources.map(s=>s.quote)}};
    appendRecord(ledger,candidate);status='candidate';
   }
   results.push({id:record.id,status,cloudVersion:current?.version,sourceVersion:record.version});
  }
  const receipt={schemaVersion:1,batchHash,source,applied:apply,insertedTurns,turnMap,memories:results,conflicts:results.filter(r=>r.status==='conflict')};
  if(apply){for(const write of pending)write();this.store.setState(sourceKey,source.dataIdentity);commitLedger(this.store, ledger);
   db.prepare('INSERT INTO independent_store_import_receipts VALUES (?,?)').run(batchHash,JSON.stringify(receipt));}
  return receipt;
 }
}
