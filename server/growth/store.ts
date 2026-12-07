import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {StoredTurn} from '../store.js';

export type GrowthSource = {
  turnId:number; sessionId:string; role:'user'|'assistant'; content:string;
  version:string; rootId:string; delivery:'text'|'spoken'|'partial'|'unknown';
};
export type GrowthInput = {
  idempotencyKey:string; kind:string; content:string; sources:GrowthSource[];
  assessment:Record<string,unknown>; supersedes?:string;
};
export type GrowthRecord = GrowthInput & {
  id:string; sequence:number; createdAt:string; roots:string[]; active:boolean; sourcesValid?:boolean;
};
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Same SQLite authority as conversation originals; never writes persona or owner state. */
export class GrowthStore {
  constructor(private readonly db:DatabaseSync, private readonly turn:(row:Record<string,unknown>)=>StoredTurn) {
    db.exec(`CREATE TABLE IF NOT EXISTS growth_records (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE, input_hash TEXT NOT NULL,
      body_json TEXT NOT NULL, supersedes TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ); CREATE INDEX IF NOT EXISTS growth_supersedes ON growth_records(supersedes);
    CREATE TABLE IF NOT EXISTS growth_outbox (
      sequence INTEGER PRIMARY KEY, consumed INTEGER NOT NULL DEFAULT 0
    ); CREATE TABLE IF NOT EXISTS growth_ingestion_queue (
      turn_id INTEGER PRIMARY KEY, user_turn_id INTEGER NOT NULL, session_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, heard INTEGER NOT NULL DEFAULT 0
    ); CREATE TRIGGER IF NOT EXISTS growth_enqueue_turn AFTER INSERT ON turns
      WHEN NEW.role='assistant' AND NEW.operation_id IS NOT NULL AND NEW.independent_source_store IS NULL
      AND EXISTS(SELECT 1 FROM turns WHERE role='user' AND session_id=NEW.session_id AND operation_id=NEW.operation_id AND independent_source_store IS NULL)
      BEGIN INSERT OR IGNORE INTO growth_ingestion_queue(turn_id,user_turn_id,session_id)
      SELECT NEW.id,id,NEW.session_id FROM turns WHERE role='user' AND session_id=NEW.session_id AND operation_id=NEW.operation_id AND independent_source_store IS NULL; END;
      UPDATE growth_ingestion_queue SET status='failed' WHERE status='processing' AND attempts>=2;
      UPDATE growth_ingestion_queue SET status='pending' WHERE status='processing' AND attempts<2;
    `);
    // A late source correction re-evaluates only the exchange which consumed it.
    // Already published revisions stay in history; reads verify their source version.
    db.exec(`CREATE TRIGGER IF NOT EXISTS growth_changed_turn AFTER UPDATE OF content, recognition_json, playback_json ON turns
      WHEN OLD.content IS NOT NEW.content OR OLD.recognition_json IS NOT NEW.recognition_json OR OLD.playback_json IS NOT NEW.playback_json
      BEGIN UPDATE growth_ingestion_queue SET status='pending', attempts=0, retry_at=0 WHERE turn_id=NEW.id OR user_turn_id=NEW.id; END;`);
    for (const prefix of ['memory.asr-confirmations.v1.', 'memory.asr-evidence.v1.']) {
      for (const op of ['INSERT','UPDATE','DELETE']) {
        const row = op === 'DELETE' ? 'OLD' : 'NEW';
        const name = prefix.includes('confirmations') ? 'confirmed' : 'evidence';
        db.exec(`CREATE TRIGGER IF NOT EXISTS growth_asr_${name}_${op} AFTER ${op} ON app_state
          WHEN ${row}.key GLOB '${prefix}*' BEGIN
          UPDATE growth_ingestion_queue SET status='pending',attempts=0,retry_at=0
          WHERE user_turn_id=CAST(substr(${row}.key,${prefix.length+1}) AS INTEGER); END;`);
      }
    }
    for(const operation of ['INSERT','UPDATE','DELETE'])db.exec(`CREATE TRIGGER IF NOT EXISTS memory_backup_growth_${operation} AFTER ${operation} ON growth_records BEGIN UPDATE memory_backup_revision SET revision=revision+1 WHERE singleton=1; END;`);
  }

  nextPending():{turnId:number;userTurnId:number;sessionId:string;attempts:number}|undefined {
    const row=this.db.prepare(`UPDATE growth_ingestion_queue SET status='processing',attempts=attempts+1
      WHERE turn_id=(SELECT turn_id FROM growth_ingestion_queue WHERE status IN ('pending','failed') AND attempts<2 AND retry_at<=? ORDER BY turn_id LIMIT 1)
      RETURNING turn_id,user_turn_id,session_id,attempts`).get(Date.now());
    if(!row)return;
    return {turnId:Number(row.turn_id),userTurnId:Number(row.user_turn_id),sessionId:String(row.session_id),attempts:Number(row.attempts)};
  }

  finishPending(turnId:number,status:'completed'|'failed',retryAt=Date.now()):void {
    if(!['completed','failed'].includes(status)||!Number.isFinite(retryAt))throw Error('成长队列状态无效');
    this.db.prepare("UPDATE growth_ingestion_queue SET status=?,retry_at=? WHERE turn_id=? AND status='processing'").run(status,retryAt,turnId);
  }

  confirmVoicePlayback(sessionId:string,responseId:string):void {
    this.db.prepare(`UPDATE growth_ingestion_queue SET heard=1 WHERE session_id=? AND turn_id IN
      (SELECT id FROM turns WHERE session_id=? AND operation_id=? AND role='assistant')`).run(sessionId,sessionId,responseId);
  }

  source(turnId:number):GrowthSource|undefined {
    if(!Number.isSafeInteger(turnId)||turnId<1)return;
    const row=this.db.prepare('SELECT * FROM turns WHERE id=? AND independent_source_store IS NULL').get(turnId);
    if(!row)return;
    const t=this.turn(row);
    if(t.recognition?.status==='pending')return;
    const state=(key:string)=>this.db.prepare('SELECT value FROM app_state WHERE key=?').get(key)?.value??null;
    const paired=t.operationId?this.db.prepare("SELECT id FROM turns WHERE session_id=? AND operation_id=? AND role='user' AND independent_source_store IS NULL").get(t.sessionId,t.operationId):undefined;
    const root=t.role==='user'?turnId:Number(paired?.id??this.db.prepare("SELECT MAX(id) AS id FROM turns WHERE session_id=? AND role='user' AND id < ? AND independent_source_store IS NULL").get(t.sessionId,turnId)?.id);
    if(!root)return;
    let content=t.content,delivery:GrowthSource['delivery']='text';
    if(row.playback_json&&!t.playback)return;
    if(!t.playback&&t.role==='assistant'&&t.operationId&&this.db.prepare("SELECT 1 FROM turn_latency_logs WHERE response_id=? AND channel='voice'").get(t.operationId)){
      if(!this.db.prepare("SELECT 1 FROM growth_ingestion_queue WHERE turn_id=? AND heard=1").get(turnId))return;
      delivery='spoken';
    }
    if(t.playback){
      // Unknown/unheard suffixes can prove generation, never heard speech or gate evidence.
      content=t.playback.spokenPrefix;
      delivery=content ? (t.playback.incomplete||t.playback.interrupted?'partial':'spoken'):'unknown';
      if(!content)return;
      if(!t.content.startsWith(content))return;
    }
    const version=hash([row.id,row.session_id,row.role,row.content,row.created_at,row.playback_json??null,row.recognition_json??null,
      state('memory.asr-evidence.v1.'+turnId),state('memory.asr-confirmations.v1.'+turnId)]);
    return {turnId,sessionId:t.sessionId,role:t.role,content,version,rootId:`turn:${root}`,delivery};
  }

  private valid(source:GrowthSource):boolean {
    const current=this.source(source.turnId);
    return !!current && (Object.keys(current) as Array<keyof GrowthSource>).every(key=>current[key]===source[key]);
  }

  commit(input:GrowthInput):{record:GrowthRecord;created:boolean} {
    if(!input.idempotencyKey?.trim()||!input.kind?.trim()||!input.content?.trim()||!input.sources?.length||!input.assessment||typeof input.assessment!=='object')throw Error('成长记录缺少内容、来源或评估');
    const inputHash=hash(input);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old=this.db.prepare('SELECT * FROM growth_records WHERE idempotency_key=?').get(input.idempotencyKey);
      if(old){
        if(old.input_hash!==inputHash)throw Error('成长幂等键对应不同内容');
        const record=this.map(old);this.db.exec('COMMIT');return {record,created:false};
      }
      if(!input.sources.every(source=>this.valid(source)))throw Error('成长来源已变化、不可用或不存在');
      if(input.supersedes){
        const previous=this.get(input.supersedes);
        if(!previous)throw Error('被修订成长记录不是有效当前版本');
      }
      const id='growth:'+hash([input.idempotencyKey,inputHash]).slice(0,32);
      const result=this.db.prepare('INSERT INTO growth_records(id,idempotency_key,input_hash,body_json,supersedes) VALUES (?,?,?,?,?)').run(id,input.idempotencyKey,inputHash,JSON.stringify(input),input.supersedes??null);
      this.db.prepare('INSERT INTO growth_outbox(sequence) VALUES (?)').run(result.lastInsertRowid);
      const record=this.map(this.db.prepare('SELECT * FROM growth_records WHERE id=?').get(id)!);
      this.db.exec('COMMIT');return {record,created:true};
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }

  private map(row:Record<string,unknown>):GrowthRecord {
    const input=JSON.parse(String(row.body_json)) as GrowthInput;
    const superseded=row.has_successor!==undefined?Boolean(row.has_successor):!!this.db.prepare('SELECT 1 FROM growth_records WHERE supersedes=?').get(String(row.id));
    const decision=input.assessment.decision as {decision?:unknown}|undefined;
    const eligible=!!decision&&['direct','independent_support','correction'].includes(String(decision.decision));
    const sourcesValid = input.sources.every(source=>this.valid(source));
    return {...input,id:String(row.id),sequence:Number(row.sequence),createdAt:String(row.created_at),
      roots:[...new Set(input.sources.map(source=>source.rootId))].sort(),sourcesValid,active:eligible&&!superseded&&sourcesValid};
  }

  get(id:string,options:{history?:boolean}={}):GrowthRecord|undefined {
    const row=this.db.prepare('SELECT * FROM growth_records WHERE id=?').get(id);
    if(!row)return;
    const record=this.map(row);return options.history||record.active?record:undefined;
  }

  list(options:{history?:boolean;sessionId?:string;limit?:number}={}):GrowthRecord[] {
    const limit=Math.max(0,Math.min(1000,options.limit??100));
    if(!limit)return [];
    const conditions:string[]=[];
    const params:string[]=[];
    if(!options.history){conditions.push("json_extract(body_json,'$.assessment.decision.decision') IN ('direct','independent_support','correction')");conditions.push('NOT EXISTS(SELECT 1 FROM growth_records successor WHERE successor.supersedes=g.id)');}
    if(options.sessionId){conditions.push("EXISTS(SELECT 1 FROM json_each(g.body_json,'$.sources') source WHERE json_extract(source.value,'$.sessionId')=?)");params.push(options.sessionId);}
    const rows=this.db.prepare(`SELECT g.*, EXISTS(SELECT 1 FROM growth_records successor WHERE successor.supersedes=g.id) AS has_successor FROM growth_records g ${conditions.length?'WHERE '+conditions.join(' AND '):''} ORDER BY sequence DESC`).iterate(...params);
    const result:GrowthRecord[]=[];
    // Validate before limit, but stop streaming as soon as enough live rows exist.
    for(const row of rows){const record=this.map(row);if(options.history||record.active)result.push(record);if(result.length>=limit)break;}
    return result;
  }

  allHistory():GrowthRecord[] {
    return this.db.prepare('SELECT g.*, EXISTS(SELECT 1 FROM growth_records s WHERE s.supersedes=g.id) AS has_successor FROM growth_records g ORDER BY sequence').all().map(row=>this.map(row));
  }

  nextRetryAt():number|undefined {
    const time=this.db.prepare("SELECT MIN(retry_at) AS at FROM growth_ingestion_queue WHERE status='failed' AND attempts<2").get()?.at;
    return typeof time==='number' ? time : undefined;
  }

  replay():{records:GrowthRecord[];fingerprint:string} {
    const records=this.db.prepare('SELECT g.*, EXISTS(SELECT 1 FROM growth_records successor WHERE successor.supersedes=g.id) AS has_successor FROM growth_records g ORDER BY sequence').all().map(row=>this.map(row)).filter(record=>record.active);
    return {records,fingerprint:hash(records)};
  }
}
