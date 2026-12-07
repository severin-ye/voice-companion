import {readGrowthActivity} from './growth/activity.js';
import {readGrowthStories} from './growth/stories.js';
import {recoveryPayloadHash} from './recovery-payload.js';
import {persistRecognitionEvidence, readRecognitionEvidence, recognitionEvidenceKey, type VoiceRecognitionReview} from './asr-evidence.js';
import {mergeRecognitionVocabulary,readRecognitionVocabulary,RECOGNITION_VOCABULARY_KEY} from './asr-context.js';
import type { MemoryWriteReceipt } from "../shared/memory-write.js";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sanitizeAssistantText } from "../shared/risk-output-filter.js";
import type { AssistantSegment } from "../shared/assistant-content.js";
import type { SearchResult } from "../shared/chat-events.js";
import type { ChatTurnResult } from "./chat-turn.js";
import {GrowthStore} from './growth/store.js';
import {getGrowthResponseReceipt, growthRecordToken, type GrowthResponseReceipt} from './growth/response-scope.js';

export type StoredTurn = {
  operationId?: string;
  id: number;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  segments?: AssistantSegment[];
  playback?: VoicePlaybackState;
  recognition?: {id:string;status:'clear'|'pending';revision?:number};
  createdAt: string;
};

export type VoicePlaybackState = {
  interrupted: boolean;
  incomplete: boolean;
  spokenPrefix: string;
  modelTextOffset?: number;
};

export type DreamStatus = "open" | "pending" | "processing" | "completed" | "failed";

export type StoredSession = {
  sessionId: string;
  startedAt: string;
  endedAt?: string;
  endReason?: "manual" | "silence" | "legacy";
  dreamStatus: DreamStatus;
  dreamedAt?: string;
  memoryCount: number;
  dreamError?: string;
  memoryReceipt?: MemoryWriteReceipt;
};

export type DreamEvent = {
  id: number;
  sessionId: string;
  stage: "queued" | "reviewing" | "recall" | "extract" | "reconcile" | "completed" | "failed";
  detail: string;
  createdAt: string;
};

export type DreamActivity = StoredSession & {
  currentStage?: DreamEvent["stage"];
  currentDetail?: string;
  events: DreamEvent[];
};

export type MemoryInstructionStatus = "pending" | "processing" | "completed" | "failed";
export type MemoryInstructionJob = {
  responseId: string;
  sessionId: string;
  userText: string;
  status: MemoryInstructionStatus;
  error?: string;
  createdAt: string;
  completedAt?: string;
  receipt?: MemoryWriteReceipt;
};

export type MemoryReconciliationDecision = "add" | "skip_duplicate" | "merge" | "supersede" | "keep_both";
export type MemoryReconciliationLog = {
  id: number;
  runId: string;
  sessionId?: string;
  candidateFingerprint: string;
  candidateKind: "fact" | "preference" | "interaction" | "rule";
  candidateTitle: string;
  candidateContent: string;
  matchedMemories: unknown[];
  decision: MemoryReconciliationDecision;
  targetMemoryId?: string;
  reason: string;
  before?: unknown;
  after?: unknown;
  resultMemoryId?: string;
  provider?: string;
  status: "applied" | "fallback" | "error";
  createdAt: string;
};

export type NewMemoryReconciliationLog = Omit<MemoryReconciliationLog, "id" | "createdAt">;

export type TurnLatency = {
  responseId: string;
  sessionId: string;
  channel: "text" | "voice";
  provider?: string;
  asrMs?: number;
  memoryRecallMs?: number;
  modelOpenMs?: number;
  modelFirstTokenMs?: number;
  firstTextSentMs?: number;
  firstTextRenderedMs?: number;
  ttsFirstAudioMs?: number;
  firstPlaybackMs?: number;
  /** Same-device monotonic interval; legacy firstPlaybackMs is not this metric. */
  clientSpeechEndToPlaybackMs?: number;
  clientPlaybackEvidence?: 'device-playback-head';
  totalMs?: number;
  webSearchUsed: boolean;
  search?: SearchResult;
  createdAt?: string;
};

function parseSearchResult(value: unknown): SearchResult | undefined {
  if (!value) return;
  try {
    return JSON.parse(String(value)) as SearchResult;
  } catch {
    return;
  }
}

export type TtsSegmentEvent = "tts_started" | "first_audio" | "last_audio" | "sent" | "complete" | "failed";

export type TtsSegmentLog = {
  id: number;
  responseId: string;
  sequence: number;
  event: TtsSegmentEvent;
  textLength?: number;
  textHash?: string;
  audioBytes?: number;
  error?: string;
  createdAt: string;
};

export type NewTtsSegmentLog = {
  responseId: string;
  sequence: number;
  event: TtsSegmentEvent;
  text?: string;
  textLength?: number;
  textHash?: string;
  audioBytes?: number;
  error?: string;
  createdAt?: string;
};

export class EditablePersonaStore {
  constructor(
    private readonly bundledPath: string,
    private readonly editablePath: string,
  ) {
    if (!existsSync(this.editablePath)) {
      mkdirSync(dirname(this.editablePath), { recursive: true });
      const backup = `${this.editablePath}.bak`;
      copyFileSync(existsSync(backup) ? backup : this.bundledPath, this.editablePath);
    }
  }

  read(): string {
    return readFileSync(this.editablePath, "utf8");
  }

  update(content: string): void {
    const normalized = content.trim();
    if (!normalized) throw new Error("人设内容不能为空");
    const temporary = `${this.editablePath}.tmp`;
    const backup = `${this.editablePath}.bak`;
    writeFileSync(temporary, normalized, "utf8");
    try {
      rmSync(backup, { force: true });
      if (existsSync(this.editablePath)) renameSync(this.editablePath, backup);
      renameSync(temporary, this.editablePath);
      rmSync(backup, { force: true });
    } catch (error) {
      rmSync(temporary, { force: true });
      if (!existsSync(this.editablePath) && existsSync(backup)) renameSync(backup, this.editablePath);
      throw error;
    }
  }
}

export class ConversationStore {
  private readonly db: DatabaseSync;
  private cachedMemoryLedgerRevision: number | undefined;
  private cachedMemoryLedgerValue: string | undefined;
  readonly growth: GrowthStore;

  /** Synchronous only: caller holds the memory writer barrier. Any failed validation rolls back every import write. */
  withIndependentImportTransaction<T>(action: (db: DatabaseSync) => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = action(this.db); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  independentMemoryBranches(id: string): Array<{sourceStoreId:string; original: {record: import('./memory/evidence.js').MemoryRecord; versions: import('./memory/evidence.js').MemoryRecord[]}}> {
    return this.db.prepare("SELECT source_store, original_json FROM independent_store_imports WHERE entity = 'memory' AND original_id = ?").all(id)
      .map(row => ({sourceStoreId:String(row.source_store), original:JSON.parse(String(row.original_json))}));
  }

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      const result = this.db.prepare("PRAGMA quick_check(1)").all();
      if (result.length !== 1 || Object.values(result[0])[0] !== "ok") {
        throw new Error("数据库完整性检查失败，已停止写入；请保留原数据库和WAL日志后在副本上恢复。");
      }
    } catch (error) { this.db.close(); throw error; }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS conversation_recovery (
        kind TEXT NOT NULL, key TEXT NOT NULL, session_id TEXT NOT NULL,
        payload TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(kind,key)
      );
      CREATE INDEX IF NOT EXISTS conversation_recovery_session ON conversation_recovery(kind,session_id);
      CREATE INDEX IF NOT EXISTS conversation_recovery_utterance ON conversation_recovery(kind,session_id,json_extract(payload,'$.utteranceId'));
      CREATE TABLE IF NOT EXISTS conversation_recovery_usage(id INTEGER PRIMARY KEY CHECK(id=1),bytes INTEGER NOT NULL);
      INSERT OR IGNORE INTO conversation_recovery_usage SELECT 1,COALESCE(SUM(length(CAST(payload AS BLOB))),0) FROM conversation_recovery;
      CREATE TRIGGER IF NOT EXISTS recovery_insert_size AFTER INSERT ON conversation_recovery BEGIN
        UPDATE conversation_recovery_usage SET bytes=bytes+length(CAST(new.payload AS BLOB)) WHERE id=1;
      END;
      CREATE TRIGGER IF NOT EXISTS recovery_update_size AFTER UPDATE OF payload ON conversation_recovery BEGIN
        UPDATE conversation_recovery_usage SET bytes=bytes+length(CAST(new.payload AS BLOB))-length(CAST(old.payload AS BLOB)) WHERE id=1;
      END;
      CREATE TRIGGER IF NOT EXISTS recovery_delete_size AFTER DELETE ON conversation_recovery BEGIN
        UPDATE conversation_recovery_usage SET bytes=bytes-length(CAST(old.payload AS BLOB)) WHERE id=1;
      END;
      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        playback_json TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS growth_response_usage (
        turn_id INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        claim_id TEXT NOT NULL,
        source_token TEXT NOT NULL,
        PRIMARY KEY(turn_id, claim_id)
      );
      CREATE INDEX IF NOT EXISTS growth_response_usage_claim ON growth_response_usage(claim_id, turn_id);
      CREATE TABLE IF NOT EXISTS chat_turn_receipts (
        response_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        result_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_sessions (
        session_id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        ended_at TEXT,
        end_reason TEXT,
        dream_status TEXT NOT NULL DEFAULT 'open'
          CHECK(dream_status IN ('open', 'pending', 'processing', 'completed', 'failed')),
        dreamed_at TEXT,
        memory_count INTEGER NOT NULL DEFAULT 0,
        dream_error TEXT
      );
      CREATE TABLE IF NOT EXISTS memory_reconciliation_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        candidate_fingerprint TEXT NOT NULL,
        candidate_kind TEXT NOT NULL,
        candidate_title TEXT NOT NULL,
        candidate_content TEXT NOT NULL,
        matched_memories_json TEXT NOT NULL DEFAULT '[]',
        decision TEXT NOT NULL,
        target_memory_id TEXT,
        reason TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        result_memory_id TEXT,
        provider TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_memory_reconciliation_logs_created
      ON memory_reconciliation_logs(id DESC);
      CREATE TABLE IF NOT EXISTS turn_latency_logs (
        response_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        channel TEXT NOT NULL CHECK(channel IN ('text', 'voice')),
        provider TEXT,
        asr_ms INTEGER,
        memory_recall_ms INTEGER,
        model_open_ms INTEGER,
        model_first_token_ms INTEGER,
        first_text_sent_ms INTEGER,
        first_text_rendered_ms INTEGER,
        tts_first_audio_ms INTEGER,
        first_playback_ms INTEGER,
        total_ms INTEGER,
        web_search_used INTEGER NOT NULL DEFAULT 0,
        search_json TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_turn_latency_logs_created
      ON turn_latency_logs(created_at DESC, response_id DESC);
      CREATE TABLE IF NOT EXISTS tts_segment_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        response_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        event TEXT NOT NULL CHECK(event IN ('tts_started', 'first_audio', 'last_audio', 'sent', 'complete', 'failed')),
        text_length INTEGER,
        text_hash TEXT,
        audio_bytes INTEGER,
        error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_tts_segment_logs_recent
      ON tts_segment_logs(id DESC);
      CREATE INDEX IF NOT EXISTS idx_tts_segment_logs_response
      ON tts_segment_logs(response_id, sequence, id);
      CREATE TABLE IF NOT EXISTS dream_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_dream_events_session
      ON dream_events(session_id, id);
      CREATE TABLE IF NOT EXISTS memory_instruction_jobs (
        response_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        user_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'processing', 'completed', 'failed')),
        error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_memory_instruction_jobs_pending
      ON memory_instruction_jobs(status, created_at, response_id);
    `);
    const turnColumns = this.db.prepare("PRAGMA table_info(turns)").all() as Array<{ name: string }>;
    if (!turnColumns.some((column) => column.name === "segments_json")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN segments_json TEXT");
    }
    if (!turnColumns.some((column) => column.name === "playback_json")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN playback_json TEXT");
    }
    if (!turnColumns.some((column) => column.name === "operation_id")) {
      this.db.exec("ALTER TABLE turns ADD COLUMN operation_id TEXT");
    }
    if (!turnColumns.some((column) => column.name === 'recognition_json'))this.db.exec('ALTER TABLE turns ADD COLUMN recognition_json TEXT');
    // Existing voice envelopes predate the row marker. Backfill the independent
    // marker so later metadata loss cannot turn these messages into typed facts.
    for(const state of this.db.prepare("SELECT key FROM app_state WHERE key GLOB 'memory.asr-evidence.v1.*'").all()){
      const id=Number(decodeURIComponent(String(state.key).slice('memory.asr-evidence.v1.'.length)));
      if(!Number.isSafeInteger(id)||id<1)continue;
      const row=this.db.prepare("SELECT * FROM turns WHERE id=? AND role='user' AND recognition_json IS NULL").get(id);
      if(!row)continue;
      let reviewId='invalid-source';
      try{reviewId=readRecognitionEvidence(this,{id,sessionId:String(row.session_id),content:String(row.content)})?.id||reviewId;}catch{/* Keep damaged originals pending. */}
      this.db.prepare('UPDATE turns SET recognition_json=? WHERE id=?').run(JSON.stringify({kind:'asr',reviewId}),id);
    }
    if (!turnColumns.some((column) => column.name === 'independent_source_store')) {
      this.db.exec('ALTER TABLE turns ADD COLUMN independent_source_store TEXT');
    }
    const reconciliationColumns = this.db.prepare("PRAGMA table_info(memory_reconciliation_logs)").all() as Array<{ name: string }>;
    if (!reconciliationColumns.some((column) => column.name === "session_id")) {
      this.db.exec("ALTER TABLE memory_reconciliation_logs ADD COLUMN session_id TEXT");
    }
    const latencyColumns = this.db.prepare("PRAGMA table_info(turn_latency_logs)").all() as Array<{ name: string }>;
    if (!latencyColumns.some(column => column.name === 'client_speech_end_to_playback_ms')) {
      this.db.exec('ALTER TABLE turn_latency_logs ADD COLUMN client_speech_end_to_playback_ms REAL');
    }
    if (!latencyColumns.some(column => column.name === 'client_playback_evidence')) {
      this.db.exec('ALTER TABLE turn_latency_logs ADD COLUMN client_playback_evidence TEXT');
    }
    if (!latencyColumns.some((column) => column.name === "search_json")) {
      this.db.exec("ALTER TABLE turn_latency_logs ADD COLUMN search_json TEXT");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_memory_reconciliation_logs_session ON memory_reconciliation_logs(session_id, id DESC)");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_operation ON turns(session_id, role, operation_id)");
    this.db.exec(`
      INSERT OR IGNORE INTO conversation_sessions(
        session_id, started_at, ended_at, end_reason, dream_status, dreamed_at
      )
      SELECT session_id, MIN(created_at), MAX(created_at), 'legacy', 'completed', MAX(created_at)
      FROM turns
      GROUP BY session_id;
      UPDATE conversation_sessions SET dream_status = 'pending'
      WHERE dream_status = 'processing';
      UPDATE memory_instruction_jobs SET status = 'pending', error = NULL
      WHERE status = 'processing';
    `);
    this.installMemoryBackupRevision();
    this.db.exec(`CREATE TABLE IF NOT EXISTS independent_store_imports (
      source_store TEXT NOT NULL, entity TEXT NOT NULL, original_id TEXT NOT NULL,
      content_hash TEXT NOT NULL, original_json TEXT NOT NULL, cloud_id TEXT,
      PRIMARY KEY(source_store, entity, original_id)
    ); CREATE TABLE IF NOT EXISTS independent_store_import_receipts (
      batch_hash TEXT PRIMARY KEY, receipt_json TEXT NOT NULL
    );`);
    this.growth = new GrowthStore(this.db, row => this.mapTurn(row));
    this.db.exec(`CREATE TABLE IF NOT EXISTS memory_ledger_revision (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL
    ); INSERT OR IGNORE INTO memory_ledger_revision VALUES(1,0);`);
    for (const operation of ['INSERT','UPDATE','DELETE']) {
      const predicate=operation==='DELETE'?"OLD.key='sumoer.memory-ledger.v2'":operation==='UPDATE'?"(OLD.key='sumoer.memory-ledger.v2' OR NEW.key='sumoer.memory-ledger.v2') AND (OLD.key IS NOT NEW.key OR OLD.value IS NOT NEW.value)":"NEW.key='sumoer.memory-ledger.v2'";
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS memory_ledger_cas_${operation} AFTER ${operation} ON app_state WHEN ${predicate} BEGIN UPDATE memory_ledger_revision SET revision=revision+1 WHERE singleton=1; END;`);
    }
  }

  /** Durable semantic revision. Playback/latency/device activity must not trigger downloads. */
  private installMemoryBackupRevision(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS memory_backup_revision (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1), revision INTEGER NOT NULL
    ); INSERT OR IGNORE INTO memory_backup_revision VALUES (1, 0);`);
    this.db.exec('DROP TRIGGER IF EXISTS memory_backup_turns_UPDATE');
    const tables = ['turns', 'conversation_sessions', 'chat_turn_receipts', 'dream_events',
      'memory_instruction_jobs', 'memory_reconciliation_logs'];
    for (const table of tables) {
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
        const updateColumns = table === 'turns' && operation === 'UPDATE'
          ? ' OF session_id, role, content, segments_json, operation_id, recognition_json, created_at' : '';
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS memory_backup_${table}_${operation}
          AFTER ${operation}${updateColumns} ON ${table} BEGIN
          UPDATE memory_backup_revision SET revision = revision + 1 WHERE singleton = 1; END;`);
      }
    }
    const relevant = (row: string) => `(${row}.key GLOB 'mem0.*' OR ${row}.key GLOB 'memory.*'
      OR ${row}.key IN ('sumoer.memory-ledger.v2', 'sumoer.standing-context.v1'))`;
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      const predicate = operation === 'DELETE' ? relevant('OLD')
        : operation === 'UPDATE' ? `(${relevant('OLD')} OR ${relevant('NEW')}) AND (OLD.key IS NOT NEW.key OR OLD.value IS NOT NEW.value)`
        : relevant('NEW');
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS memory_backup_app_state_${operation}
        AFTER ${operation} ON app_state WHEN ${predicate} BEGIN
        UPDATE memory_backup_revision SET revision = revision + 1 WHERE singleton = 1; END;`);
      // Separate trigger upgrades existing databases without replacing their
      // original revision triggers, and covers progress with no ledger edit.
      const consolidation = operation==='DELETE'?"OLD.key = 'sumoer.memory-consolidation.v1'":operation==='UPDATE'?"(OLD.key = 'sumoer.memory-consolidation.v1' OR NEW.key = 'sumoer.memory-consolidation.v1') AND (OLD.key IS NOT NEW.key OR OLD.value IS NOT NEW.value)":"NEW.key = 'sumoer.memory-consolidation.v1'";
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS memory_backup_consolidation_${operation}
        AFTER ${operation} ON app_state WHEN ${consolidation} BEGIN
        UPDATE memory_backup_revision SET revision = revision + 1 WHERE singleton = 1; END;`);
      const owned = operation==='DELETE'?"OLD.key = 'sumoer.owner-prompt.v1'":operation==='UPDATE'?"(OLD.key = 'sumoer.owner-prompt.v1' OR NEW.key = 'sumoer.owner-prompt.v1') AND (OLD.key IS NOT NEW.key OR OLD.value IS NOT NEW.value)":"NEW.key = 'sumoer.owner-prompt.v1'";
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS memory_backup_owner_prompt_${operation}
        AFTER ${operation} ON app_state WHEN ${owned} BEGIN
        UPDATE memory_backup_revision SET revision = revision + 1 WHERE singleton = 1; END;`);
      const prompts = operation==='DELETE'?"OLD.key = 'sumoer.prompt-settings.v1'":operation==='UPDATE'?"(OLD.key = 'sumoer.prompt-settings.v1' OR NEW.key = 'sumoer.prompt-settings.v1') AND (OLD.key IS NOT NEW.key OR OLD.value IS NOT NEW.value)":"NEW.key = 'sumoer.prompt-settings.v1'";
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS memory_backup_prompt_settings_${operation}
        AFTER ${operation} ON app_state WHEN ${prompts} BEGIN
        UPDATE memory_backup_revision SET revision = revision + 1 WHERE singleton = 1; END;`);
    }
  }

  memoryBackupRevision(): string {
    const statement = this.db.prepare('SELECT revision FROM memory_backup_revision WHERE singleton = 1');
    statement.setReadBigInts(true);
    return String(statement.get()!.revision);
  }

  memoryBackupPath(): string { return this.path; }

  hasMemoryBackupState(): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM app_state WHERE
      (key GLOB 'mem0.*' OR key GLOB 'memory.*') LIMIT 1`).get());
  }

  appendTurn(
    sessionId: string,
    role: "user" | "assistant",
    content: string,
    segments?: AssistantSegment[],
    playback?: VoicePlaybackState,
    operationId?: string,
    growthReceipt: GrowthResponseReceipt = getGrowthResponseReceipt(),
  ): boolean {
    // SAVEPOINT also composes with commitChatTurn/appendVoiceTurn transactions.
    this.db.exec('SAVEPOINT append_turn_with_growth');
    try {
      const savedContent = role === "assistant" ? sanitizeAssistantText(content.trim()) : content.trim();
      this.db
        .prepare("INSERT OR IGNORE INTO conversation_sessions(session_id) VALUES (?)")
        .run(sessionId);
      const result = this.db
        .prepare("INSERT INTO turns(session_id, role, content, segments_json, playback_json, operation_id) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, role, operation_id) DO NOTHING")
        .run(
          sessionId,
          role,
          savedContent,
          role === "assistant" && segments?.length ? JSON.stringify(segments) : null,
          role === "assistant" && playback ? JSON.stringify(playback) : null,
          operationId || null,
        );
      if (result.changes > 0 && role === 'assistant' && savedContent) {
        const insert = this.db.prepare('INSERT OR IGNORE INTO growth_response_usage(turn_id, claim_id, source_token) VALUES (?, ?, ?)');
        for (const receipt of growthReceipt) {
          const record = this.growth.get(receipt.claimId);
          if (record?.active && growthRecordToken(record) === receipt.sourceToken) {
            insert.run(result.lastInsertRowid, receipt.claimId, receipt.sourceToken);
          }
        }
      }
      this.db.exec('RELEASE append_turn_with_growth');
      return result.changes > 0;
    } catch (error) {
      this.db.exec('ROLLBACK TO append_turn_with_growth');
      this.db.exec('RELEASE append_turn_with_growth');
      throw error;
    }
  }

  /** Original transcript and its acoustic review become visible in one transaction. */
  appendVoiceTurn(sessionId:string, content:string, operationId:string, review:VoiceRecognitionReview):boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const added=this.appendTurn(sessionId,'user',content,undefined,undefined,operationId);
      const row=this.db.prepare("SELECT id,session_id,content FROM turns WHERE session_id=? AND role='user' AND operation_id=?").get(sessionId,operationId);
      if(!row || row.content!==content.trim())throw new Error('语音操作与原始消息不一致');
      persistRecognitionEvidence(this,{id:Number(row.id),sessionId,content:String(row.content)},review);
      const marker=JSON.stringify({kind:'asr',reviewId:review.id});
      const previous=this.db.prepare('SELECT recognition_json FROM turns WHERE id=?').get(Number(row.id));
      if(previous?.recognition_json&&previous.recognition_json!==marker)throw Error('语音原始来源标记冲突');
      this.db.prepare('UPDATE turns SET recognition_json=? WHERE id=? AND recognition_json IS NULL').run(marker,Number(row.id));
      this.db.exec('COMMIT');return added;
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
  }

  updateVoicePlayback(sessionId:string,responseId:string,playback:VoicePlaybackState):void {
    this.db.prepare("UPDATE turns SET playback_json=? WHERE session_id=? AND role='assistant' AND operation_id=?")
      .run(JSON.stringify(playback),sessionId,responseId);
  }

  completedChatTurn(responseId: string, requestHash: string): ChatTurnResult | undefined {
    const row = this.db.prepare("SELECT request_hash, result_json FROM chat_turn_receipts WHERE response_id = ?").get(responseId);
    if (!row) return;
    if (row.request_hash !== requestHash) throw new Error("同一请求标识不能用于不同内容");
    return JSON.parse(String(row.result_json)) as ChatTurnResult;
  }

  commitChatTurn(responseId: string, requestHash: string, user: string, result: ChatTurnResult): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.completedChatTurn(responseId, requestHash)) {
        this.db.exec("COMMIT");
        return false;
      }
      this.appendTurn(result.sessionId, "user", user, undefined, undefined, responseId);
      this.appendTurn(result.sessionId, "assistant", result.text, result.segments, undefined, responseId);
      this.db.prepare("INSERT INTO chat_turn_receipts VALUES (?, ?, ?, ?)")
        .run(responseId, result.sessionId, requestHash, JSON.stringify(result));
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listContextTurns(currentSessionId: string, maxRounds = 50): StoredTurn[] {
    const current = (this.db.prepare('SELECT * FROM turns WHERE session_id = ? AND independent_source_store IS NULL ORDER BY id').all(currentSessionId) as Array<Record<string,unknown>>).map(row=>this.mapTurn(row));
    const currentRounds = current.filter((turn) => turn.role === "user").length;
    const remainingRounds = Math.max(0, maxRounds - currentRounds);
    if (remainingRounds === 0) return current;

    const boundary = this.db.prepare(`
      SELECT MIN(id) AS first_id FROM (
        SELECT id FROM turns
        WHERE session_id <> ? AND role = 'user' AND independent_source_store IS NULL
        ORDER BY id DESC LIMIT ?
      )
    `).get(currentSessionId, remainingRounds) as { first_id?: number | null } | undefined;
    const selected = boundary?.first_id == null
      ? []
      : (this.db.prepare(`
          SELECT id, session_id, role, content, segments_json, playback_json, operation_id, recognition_json, created_at FROM turns
          WHERE session_id <> ? AND id >= ? AND independent_source_store IS NULL ORDER BY id
        `).all(currentSessionId, boundary.first_id) as Array<Record<string, unknown>>)
        .map((row) => this.mapTurn(row));
    return [...selected, ...current].sort((left, right) => left.id - right.id);
  }

  /** Live model window. Originals and the legacy archival context API stay unchanged. */
  listRollingContextTurns(currentSessionId: string, maxRounds = 50, now = Date.now()): StoredTurn[] {
    const budget = Math.max(1, Math.min(500, Number.isFinite(maxRounds) ? Math.floor(maxRounds) : 50));
    type Pair = { user_id: number; assistant_id: number; total: number };
    // Count complete response pairs, not reads, retries, assistant greetings or pending users.
    // Only the final 44 pairs cross the SQLite boundary, even in a years-long call.
    const pairs = (sessionId: string, limit: number): Pair[] => this.db.prepare(`
      WITH paired AS (
        SELECT u.id AS user_id, (
          SELECT a.id FROM turns a WHERE a.session_id=u.session_id AND a.role='assistant'
            AND a.independent_source_store IS NULL AND a.id>u.id
            AND ((u.operation_id IS NOT NULL AND a.operation_id=u.operation_id)
              OR (u.operation_id IS NULL AND a.operation_id IS NULL AND NOT EXISTS (
                SELECT 1 FROM turns n WHERE n.session_id=u.session_id AND n.role='user'
                  AND n.independent_source_store IS NULL AND n.id>u.id AND n.id<a.id)))
          ORDER BY a.id LIMIT 1
        ) AS assistant_id FROM turns u WHERE u.session_id=? AND u.role='user'
          AND u.independent_source_store IS NULL
      ) SELECT user_id, assistant_id, COUNT(*) OVER () AS total FROM paired
        WHERE assistant_id IS NOT NULL ORDER BY user_id DESC LIMIT ?
    `).all(sessionId, limit).map(row => ({user_id:Number(row.user_id),assistant_id:Number(row.assistant_id),total:Number(row.total)})).reverse();
    const load = (selected: Pair[]): StoredTurn[] => {
      const ids = selected.flatMap(pair => [pair.user_id, pair.assistant_id]);
      if (!ids.length) return [];
      return (this.db.prepare(`SELECT * FROM turns WHERE id IN (${ids.map(()=>'?').join(',')}) ORDER BY id`)
        .all(...ids) as Array<Record<string, unknown>>).map(row => this.mapTurn(row));
    };
    const recent = pairs(currentSessionId, 44);
    const total = recent[0]?.total ?? 0;
    // Below the rollover threshold, preserve the existing cross-session scope and
    // contextRounds semantics. A new call is not proof of a trusted predecessor.
    if (total < 40) return this.listContextTurns(currentSessionId, budget);
    const activeCount = total % 40;
    const active = recent.slice(recent.length - activeCount || recent.length);
    const predecessor = recent.slice(Math.max(0, recent.length - activeCount - 4), recent.length - activeCount);
    const handoffRows = load(predecessor);
    const boundary = handoffRows.at(-1)?.createdAt;
    const boundaryMs = boundary ? Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(boundary) ? boundary : boundary.replace(' ', 'T')+'Z') : NaN;
    const handoffActive = activeCount < 8 && Number.isFinite(boundaryMs) && now - boundaryMs < 3 * 24 * 60 * 60 * 1000;
    const live = load(active.slice(-budget));
    const remaining = Math.max(0, budget - active.length);
    const carried = handoffActive && remaining > 0 ? handoffRows.slice(-Math.min(4, remaining)*2).map(turn => {
      let content = turn.content;
      let delivery = '';
      if (turn.role === 'assistant') {
        if (turn.playback) {
          content = turn.playback.spokenPrefix;
          delivery = content ? '；已播前缀（播放位置为估计）' : '；已生成，未确认听到';
        } else if (turn.operationId && this.db.prepare("SELECT 1 FROM turn_latency_logs WHERE response_id=? AND channel='voice'").get(turn.operationId)) {
          delivery = '；已生成，是否听到未知';
        }
      }
      return {...turn, segments:undefined, playback:undefined,
        content:`[临时交接；原片段:${turn.sessionId}；原消息:${turn.id}；时间:${turn.createdAt}${delivery}] ${Array.from(content).slice(0,160).join('')}`};
    }) : [];
    return [...carried, ...live];
  }

  listSessionTurns(sessionId: string): StoredTurn[] {
    const rows = this.db.prepare(`
      SELECT id, session_id, role, content, segments_json, playback_json, operation_id, recognition_json, created_at FROM turns
      WHERE session_id = ? ORDER BY julianday(created_at), id
    `).all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapTurn(row));
  }

  getLastSessionEndedAt(): string | undefined {
    const row = this.db.prepare(`
      SELECT strftime('%Y-%m-%dT%H:%M:%fZ', ended_at) AS ended_at
      FROM conversation_sessions
      WHERE julianday(ended_at) IS NOT NULL
      ORDER BY julianday(ended_at) DESC LIMIT 1
    `).get() as { ended_at: string } | undefined;
    return row?.ended_at;
  }

  endSession(sessionId: string, reason: "manual" | "silence"): void {
    this.db.prepare(`
      INSERT INTO conversation_sessions(session_id, ended_at, end_reason, dream_status)
      VALUES (?, CURRENT_TIMESTAMP, ?, 'pending')
      ON CONFLICT(session_id) DO UPDATE SET
        ended_at = COALESCE(conversation_sessions.ended_at, CURRENT_TIMESTAMP),
        end_reason = COALESCE(conversation_sessions.end_reason, excluded.end_reason),
        dream_status = CASE
          WHEN conversation_sessions.dream_status IN ('open', 'failed') THEN 'pending'
          ELSE conversation_sessions.dream_status
        END,
        dream_error = CASE
          WHEN conversation_sessions.dream_status IN ('open', 'failed') THEN NULL
          ELSE conversation_sessions.dream_error
        END
    `).run(sessionId, reason);
  }

  appendDreamEvent(sessionId: string, stage: DreamEvent["stage"], detail: string): void {
    this.db.prepare("INSERT INTO dream_events(session_id, stage, detail) VALUES (?, ?, ?)")
      .run(sessionId, stage, detail.trim());
  }

  enqueueMemoryInstruction(responseId: string, sessionId: string, userText: string): boolean {
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO memory_instruction_jobs(response_id, session_id, user_text)
      VALUES (?, ?, ?)
    `).run(responseId, sessionId, userText.trim());
    return Number(result.changes) === 1;
  }

  getMemoryInstructionJob(responseId: string): MemoryInstructionJob | undefined {
    const row = this.db.prepare("SELECT * FROM memory_instruction_jobs WHERE response_id = ?")
      .get(responseId) as Record<string, unknown> | undefined;
    return row ? this.mapMemoryInstructionJob(row) : undefined;
  }

  nextPendingMemoryInstruction(): MemoryInstructionJob | undefined {
    const row = this.db.prepare(`
      SELECT * FROM memory_instruction_jobs
      WHERE status = 'pending' ORDER BY created_at, response_id LIMIT 1
    `).get() as Record<string, unknown> | undefined;
    return row ? this.mapMemoryInstructionJob(row) : undefined;
  }

  claimMemoryInstruction(responseId: string): boolean {
    const result = this.db.prepare(`
      UPDATE memory_instruction_jobs SET status = 'processing', error = NULL
      WHERE response_id = ? AND status = 'pending'
    `).run(responseId);
    return Number(result.changes) === 1;
  }

  completeMemoryInstruction(responseId: string, receipt?: MemoryWriteReceipt): void {
    if (receipt) this.setState(`memory.instruction.receipt.v1.${responseId}`, JSON.stringify(receipt));
    this.db.prepare(`
      UPDATE memory_instruction_jobs
      SET status = 'completed', error = NULL, completed_at = CURRENT_TIMESTAMP
      WHERE response_id = ? AND status = 'processing'
    `).run(responseId);
  }

  failMemoryInstruction(responseId: string, error: string, receipt?: MemoryWriteReceipt): void {
    if (receipt) this.setState(`memory.instruction.receipt.v1.${responseId}`, JSON.stringify(receipt));
    this.db.prepare(`
      UPDATE memory_instruction_jobs SET status = 'failed', error = ?
      WHERE response_id = ? AND status = 'processing'
    `).run(error.slice(0, 500), responseId);
  }

  requeueFailedMemoryInstructions(): void {
    this.db.prepare(`
      UPDATE memory_instruction_jobs SET status = 'pending', error = NULL
      WHERE status = 'failed'
    `).run();
  }

  private mapMemoryInstructionJob(row: Record<string, unknown>): MemoryInstructionJob {
    return {
      ...(this.getState(`memory.instruction.receipt.v1.${row.response_id}`) ? { receipt: JSON.parse(this.getState(`memory.instruction.receipt.v1.${row.response_id}`)!) } : {}),
      responseId: String(row.response_id),
      sessionId: String(row.session_id),
      userText: String(row.user_text),
      status: row.status as MemoryInstructionStatus,
      error: row.error ? String(row.error) : undefined,
      createdAt: String(row.created_at),
      completedAt: row.completed_at ? String(row.completed_at) : undefined,
    };
  }

  listDreamEvents(sessionId: string): DreamEvent[] {
    const rows = this.db.prepare(`
      SELECT id, session_id, stage, detail, created_at
      FROM dream_events WHERE session_id = ? ORDER BY id
    `).all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      sessionId: String(row.session_id),
      stage: row.stage as DreamEvent["stage"],
      detail: String(row.detail),
      createdAt: String(row.created_at),
    }));
  }

  listDreamActivity(limit = 100): DreamActivity[] {
    return this.listSessions(limit)
      .filter((session) => Boolean(session.endedAt))
      .map((session) => {
        const events = this.listDreamEvents(session.sessionId);
        const current = events.at(-1);
        return {
          ...session,
          currentStage: current?.stage,
          currentDetail: current?.detail,
          events,
        };
      });
  }

  requeueFailedDreams(): void {
    this.db.prepare("UPDATE conversation_sessions SET dream_status = 'pending' WHERE dream_status = 'failed'").run();
  }

  nextPendingDreamSession(): StoredSession | undefined {
    const row = this.db.prepare(`
      SELECT * FROM conversation_sessions
      WHERE dream_status = 'pending' AND ended_at IS NOT NULL
      ORDER BY julianday(ended_at) DESC, session_id DESC LIMIT 1
    `).get() as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  claimDream(sessionId: string): boolean {
    const result = this.db.prepare(`
      UPDATE conversation_sessions SET dream_status = 'processing', dream_error = NULL
      WHERE session_id = ? AND dream_status = 'pending'
    `).run(sessionId);
    const claimed = Number(result.changes) === 1;
    if (claimed) this.appendDreamEvent(sessionId, "reviewing", "正在读取本次通话的完整原话");
    return claimed;
  }

  completeDream(sessionId: string, memoryCount: number, receipt?: MemoryWriteReceipt): void {
    if (receipt?.failed) throw new Error("含失败项的记忆回执不能标为梦境完成");
    if (receipt) this.setState(`memory.dream.receipt.v1.${sessionId}`, JSON.stringify(receipt));
    this.db.prepare(`
      UPDATE conversation_sessions
      SET dream_status = 'completed', dreamed_at = CURRENT_TIMESTAMP,
          memory_count = ?, dream_error = NULL
      WHERE session_id = ? AND dream_status = 'processing'
    `).run(memoryCount, sessionId);
    this.appendDreamEvent(
      sessionId,
      "completed",
      receipt ? `已完成：新增或更新 ${receipt.written} 条，已有记录 ${receipt.existing} 条，审核拒绝 ${receipt.rejected} 条，失败 ${receipt.failed} 条${receipt.status === "empty" ? "；本次未提取到候选，未新增记忆" : ""}`
        : memoryCount > 0 ? `已完成，本次形成 ${memoryCount} 条长期记忆` : "已完成，本次新增 0 条长期记忆（旧任务未记录细分原因）",
    );
  }

  failDream(sessionId: string, error: string, receipt?: MemoryWriteReceipt): void {
    if (receipt) this.setState(`memory.dream.receipt.v1.${sessionId}`, JSON.stringify(receipt));
    this.db.prepare(`
      UPDATE conversation_sessions SET dream_status = 'failed', dream_error = ?
      WHERE session_id = ? AND dream_status = 'processing'
    `).run(error.slice(0, 500), sessionId);
    this.appendDreamEvent(sessionId, "failed", `做梦失败：${error.slice(0, 500)}`);
  }

  getSession(sessionId: string): StoredSession | undefined {
    const row = this.db.prepare("SELECT * FROM conversation_sessions WHERE session_id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  listSessions(limit = 100): StoredSession[] {
    const rows = this.db.prepare(`
      SELECT * FROM conversation_sessions ORDER BY started_at DESC, session_id DESC LIMIT ?
    `).all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapSession(row));
  }

  private mapSession(row: Record<string, unknown>): StoredSession {
    return {
      ...(this.getState(`memory.dream.receipt.v1.${row.session_id}`) ? { memoryReceipt: JSON.parse(this.getState(`memory.dream.receipt.v1.${row.session_id}`)!) } : {}),
      sessionId: String(row.session_id),
      startedAt: String(row.started_at),
      endedAt: row.ended_at ? String(row.ended_at) : undefined,
      endReason: row.end_reason as StoredSession["endReason"],
      dreamStatus: row.dream_status as DreamStatus,
      dreamedAt: row.dreamed_at ? String(row.dreamed_at) : undefined,
      memoryCount: Number(row.memory_count || 0),
      dreamError: row.dream_error ? String(row.dream_error) : undefined,
    };
  }

  listTurns(limit = 100): StoredTurn[] {
    const rows = this.db
      .prepare(
        "SELECT id, session_id, role, content, segments_json, playback_json, operation_id, recognition_json, created_at FROM turns WHERE independent_source_store IS NULL ORDER BY id DESC LIMIT ?",
      )
      .all(limit) as Array<Record<string, unknown>>;

    return rows.reverse().map((row) => this.mapTurn(row));
  }

  countTurns(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM turns").get() as { count: number };
    return Number(row.count);
  }

  countTimelineTurns(): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM turns WHERE independent_source_store IS NULL').get()!.count);
  }

  countTurnsBefore(beforeId: number): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM turns WHERE id < ? AND independent_source_store IS NULL")
      .get(beforeId) as { count: number };
    return Number(row.count);
  }

  listTurnsPage(limit = 100, beforeId?: number): StoredTurn[] {
    const rows = beforeId === undefined
      ? this.db.prepare(
        "SELECT id, session_id, role, content, segments_json, playback_json, operation_id, recognition_json, created_at FROM turns WHERE independent_source_store IS NULL ORDER BY id DESC LIMIT ?",
        ).all(limit)
      : this.db.prepare(
        "SELECT id, session_id, role, content, segments_json, playback_json, operation_id, recognition_json, created_at FROM turns WHERE id < ? AND independent_source_store IS NULL ORDER BY id DESC LIMIT ?",
        ).all(beforeId, limit);
    return (rows as Array<Record<string, unknown>>).reverse().map((row) => this.mapTurn(row));
  }

  deleteSession(sessionId: string): void {
    this.db.prepare('DELETE FROM conversation_recovery WHERE session_id = ?').run(sessionId);
    this.db.prepare("DELETE FROM chat_turn_receipts WHERE session_id = ?").run(sessionId);
    this.db.prepare("DELETE FROM turns WHERE session_id = ?").run(sessionId);
    this.db.prepare("DELETE FROM conversation_sessions WHERE session_id = ?").run(sessionId);
  }

  private mapTurn(row: Record<string, unknown>): StoredTurn {
    let segments: AssistantSegment[] | undefined;
    try {
      const parsed = row.segments_json ? JSON.parse(String(row.segments_json)) : undefined;
      if (Array.isArray(parsed) && parsed.every((segment) =>
        segment && ["speech", "action", "voice"].includes(segment.kind) && typeof segment.text === "string")) {
        segments = parsed as AssistantSegment[];
      }
    } catch {
      segments = undefined;
    }
    let playback: VoicePlaybackState | undefined;
    try {
      const parsed = row.playback_json ? JSON.parse(String(row.playback_json)) : undefined;
      if (
        parsed && typeof parsed === "object"
        && typeof parsed.interrupted === "boolean"
        && typeof parsed.incomplete === "boolean"
        && typeof parsed.spokenPrefix === "string"
      ) {
        playback = parsed as VoicePlaybackState;
      }
    } catch {
      playback = undefined;
    }
    let recognition: StoredTurn['recognition'];
    if(row.role==='user') {
      try {const marker=row.recognition_json?JSON.parse(String(row.recognition_json)):undefined;
        if(marker&&(marker.kind!=='asr'||typeof marker.reviewId!=='string'))throw Error('语音来源标记损坏');
        const review=readRecognitionEvidence(this,{id:Number(row.id),sessionId:String(row.session_id),content:String(row.content)});
        if(row.recognition_json&&(!review||marker?.reviewId!==review.id))throw Error('语音原始证据缺失或冲突');
        if(review)recognition={id:review.id,status:review.status,revision:1};
      } catch {recognition={id:'invalid-source',status:'pending',revision:1};}
    }
    return {
      recognition,
      operationId: row.operation_id ? String(row.operation_id) : undefined,
      id: Number(row.id),
      sessionId: String(row.session_id),
      role: row.role as "user" | "assistant",
      content: row.role === "assistant" ? sanitizeAssistantText(String(row.content)) : String(row.content),
      segments,
      playback,
      createdAt: String(row.created_at),
    };
  }

  importLegacyDatabase(sourcePath: string): { imported: number; skipped: number } {
    if (!existsSync(sourcePath) || resolve(sourcePath) === resolve(this.path)) {
      return { imported: 0, skipped: 0 };
    }
    const source = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      // Keep the raw rows and all their provenance in one consistent source snapshot.
      source.exec('BEGIN');
      const sourceTurns=source.prepare('SELECT * FROM turns ORDER BY id').all() as Array<Record<string,unknown>>;
      const hasState=source.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='app_state'").get();
      const sourceStates=hasState?source.prepare("SELECT key,value FROM app_state WHERE key GLOB 'memory.asr-*' OR key GLOB 'mem0.asr-*' OR key=? ORDER BY key").all(RECOGNITION_VOCABULARY_KEY) as Array<{key:string;value:string}>:[];
      const sourceValues=new Map(sourceStates.map(s=>[s.key,s.value]));
      const sourceStore={getState:(key:string)=>sourceValues.get(key)};
      const sourceById=new Map(sourceTurns.map(row=>[String(row.id),row]));
      const reviews=new Map<string,VoiceRecognitionReview>();
      for(const row of sourceTurns){
        const review=readRecognitionEvidence(sourceStore,{id:Number(row.id),sessionId:String(row.session_id),content:String(row.content)});
        if(row.recognition_json){const marker=JSON.parse(String(row.recognition_json));if(marker?.kind!=='asr'||!review||marker.reviewId!==review.id)throw Error('旧库语音来源标记与完整证据缺失或冲突');}
        if(review){if(row.role!=='user')throw Error('旧库语音来源角色无效');reviews.set(String(row.id),review);}
      }
      for(const state of sourceStates){
        if(state.key.startsWith('memory.asr-evidence.v1.')){const envelope=JSON.parse(state.value);if(!sourceById.has(String(envelope.turnId))||recognitionEvidenceKey(envelope.turnId)!==state.key||!reviews.has(String(envelope.turnId)))throw Error('旧库语音证据缺少对应原始消息或引用不匹配');}
        else if(!state.key.startsWith('memory.asr-confirmations.v1.')&&!state.key.startsWith('mem0.asr-clarification.v1.')&&!state.key.startsWith('memory.asr-import-map.v1.')&&state.key!==RECOGNITION_VOCABULARY_KEY)throw Error('旧库包含不支持的语音来源状态，需完整备份恢复');
      }
      const sourceHash=createHash('sha256').update(JSON.stringify(sourceTurns)).digest('hex');
      const mappingKey='memory.asr-import-map.v1.'+sourceHash;
      this.db.exec('BEGIN IMMEDIATE');
      try{
      const priorRaw=this.getState(mappingKey),prior=priorRaw?JSON.parse(priorRaw):undefined;
      const turnMap:Record<string,number>={};
      const used=new Set<number>();
      const identity=(row:Record<string,unknown>)=>JSON.stringify([row.session_id,row.role,row.content,row.created_at,row.segments_json??null,row.playback_json??null,row.operation_id??null]);
      const existing=this.db.prepare('SELECT * FROM turns ORDER BY id').all() as Array<Record<string,unknown>>;
      let imported=0,skipped=0;
      for(const row of sourceTurns){
        const originalId=String(row.id),mapped=prior?.turnMap?.[originalId];
        const sourceReview=reviews.get(originalId);
        let actual=mapped?existing.find(t=>Number(t.id)===mapped):existing.find(t=>{
          if(used.has(Number(t.id))||identity(t)!==identity(row))return false;
          const destinationReview=readRecognitionEvidence(this,{id:Number(t.id),sessionId:String(t.session_id),content:String(t.content)});
          return sourceReview?.id===destinationReview?.id;
        });
        if(mapped&&(!actual||identity(actual)!==identity(row)))throw Error('旧库导入映射的原话已变化，未覆盖');
        const operationId=row.operation_id==null?null:String(row.operation_id);
        if(actual){
          if(operationId&&actual.operation_id&&actual.operation_id!==operationId)throw Error('旧库原始操作标识冲突，未覆盖');
          if(operationId&&!actual.operation_id)this.db.prepare('UPDATE turns SET operation_id=? WHERE id=?').run(operationId,Number(actual.id));
          skipped++;
        }else{
          const result=this.db.prepare('INSERT INTO turns(session_id,role,content,created_at,segments_json,playback_json,operation_id,independent_source_store) VALUES (?,?,?,?,?,?,?,?)').run(String(row.session_id),String(row.role),String(row.content),String(row.created_at),row.segments_json==null?null:String(row.segments_json),row.playback_json==null?null:String(row.playback_json),operationId,row.independent_source_store==null?null:String(row.independent_source_store));
          actual={...row,id:Number(result.lastInsertRowid)};imported++;
        }
        const id=Number(actual.id);used.add(id);turnMap[originalId]=id;
        const review=reviews.get(originalId);
        if(review){
          persistRecognitionEvidence(this,{id,sessionId:String(row.session_id),content:String(row.content)},review);
          const marker=JSON.stringify({kind:'asr',reviewId:review.id});
          if(actual.recognition_json&&actual.recognition_json!==marker)throw Error('旧库导入语音来源标记冲突');
          this.db.prepare('UPDATE turns SET recognition_json=? WHERE id=? AND recognition_json IS NULL').run(marker,id);
        }else if(actual.recognition_json)throw Error('相同原话存在不同语音来源，未合并身份');
      }
      const remapId=(value:unknown):number=>{const id=turnMap[String(value)];if(!id)throw Error('旧库语音确认引用缺少原始消息');return id;};
      const writeImmutable=(key:string,value:string)=>{const old=this.getState(key);if(old!==undefined&&old!==value)throw Error('旧库语音确认状态冲突，原件未覆盖');if(old===undefined)this.setState(key,value);};
      for(const state of sourceStates){
        if(state.key.startsWith('memory.asr-confirmations.v1.')){
          const target=state.key.slice('memory.asr-confirmations.v1.'.length),history=JSON.parse(state.value);
          if(!Array.isArray(history))throw Error('旧库字形确认历史损坏');
          const mapped=history.map(entry=>{
            if(String(entry.targetTurnId)!==target||entry.targetRecognitionId&&reviews.get(target)?.id!==entry.targetRecognitionId||sourceById.get(String(entry.questionTurnId))?.role!=='assistant'||sourceById.get(String(entry.questionTurnId))?.content!==entry.questionOriginal||sourceById.get(String(entry.answerTurnId))?.role!=='user'||sourceById.get(String(entry.answerTurnId))?.content!==entry.answerOriginal)throw Error('旧库字形确认原始来源不匹配');
            return {...entry,targetTurnId:remapId(entry.targetTurnId),questionTurnId:remapId(entry.questionTurnId),answerTurnId:remapId(entry.answerTurnId)};
          });
          writeImmutable('memory.asr-confirmations.v1.'+remapId(target),JSON.stringify(mapped));
        }else if(state.key.startsWith('mem0.asr-clarification.v1.')){
          const pending=JSON.parse(state.value),original=sourceById.get(String(pending.turnId));
          if(!original||original.session_id!==pending.sessionId||original.content!==pending.rawText||original.operation_id!==state.key.slice('mem0.asr-clarification.v1.'.length))throw Error('旧库待确认问题与原始操作不匹配');
          writeImmutable(state.key,JSON.stringify({...pending,turnId:remapId(pending.turnId),...(pending.answerTurnId!=null?{answerTurnId:remapId(pending.answerTurnId)}:{}),...(pending.questionTurnId!=null?{questionTurnId:remapId(pending.questionTurnId)}:{})}));
        }
      }
      if(sourceValues.has(RECOGNITION_VOCABULARY_KEY)){
        const terms=readRecognitionVocabulary(sourceStore);
        for(const term of terms){
          let sourceId=term.sourceId;
          if(sourceId.startsWith('turn:')){
            const originalId=sourceId.slice(5),original=sourceById.get(originalId);
            if(!original||original.role!=='user'||original.content!==term.confirmation)throw Error('旧库识别词汇确认来源不匹配');
            sourceId='turn:'+remapId(originalId);
          }
          mergeRecognitionVocabulary(this,{terms:[{word:term.word,sourceId,confirmation:term.confirmation}]});
        }
      }
      // Original IDs and JSON are retained for audit; no private source path is stored.
      const mapping={sourceHash,turnMap,originalStates:sourceStates};
      if(prior&&JSON.stringify(prior.turnMap)!==JSON.stringify(turnMap))throw Error('旧库原始消息映射冲突');
      this.setState(mappingKey,JSON.stringify(mapping));
      this.db.exec(`
        INSERT OR IGNORE INTO conversation_sessions(
          session_id, started_at, ended_at, end_reason, dream_status, dreamed_at
        )
        SELECT session_id, MIN(created_at), MAX(created_at), 'legacy', 'completed', MAX(created_at)
        FROM turns GROUP BY session_id;
      `);
      this.db.exec('COMMIT');source.exec('COMMIT');return { imported, skipped };
      }catch(error){this.db.exec('ROLLBACK');throw error;}
    } finally {
      source.close();
    }
  }

  recoveryGet<T>(kind: string, key: string): T | undefined {
    const row = this.db.prepare('SELECT payload FROM conversation_recovery WHERE kind=? AND key=?').get(kind,key);
    return row ? JSON.parse(String(row.payload)) as T : undefined;
  }

  recoveryVoiceSource(sessionId:string,responseId:string):{text:string;review:VoiceRecognitionReview}|undefined {
    const row=this.db.prepare("SELECT * FROM turns WHERE session_id=? AND role='user' AND operation_id=?").get(sessionId,responseId);
    if(!row)return;const turn=this.mapTurn(row);const review=readRecognitionEvidence(this,turn);
    return review?{text:turn.content,review}:undefined;
  }

  recoveryCompactVoiceInput(sessionId:string,utteranceId:string,responseId:string):void {
    const source=this.recoveryVoiceSource(sessionId,responseId);if(!source)return;
    this.db.exec('SAVEPOINT compact_voice_input');
    try{
      const inputs=this.db.prepare("SELECT key,payload FROM conversation_recovery WHERE kind='voice.input' AND session_id=? AND json_extract(payload,'$.utteranceId')=?").all(sessionId,utteranceId);
      for(const row of inputs){
        const message=JSON.parse(String(row.payload)),key=String(row.key),payloadHash=recoveryPayloadHash(message);
        const receipt=this.recoveryGet<{payloadHash:string}>('voice.receipt',key);
        if(receipt&&receipt.payloadHash!==payloadHash)throw Error('语音归档与送达回执不一致');
        this.db.prepare("DELETE FROM conversation_recovery WHERE kind='voice.input' AND key=?").run(key);
        const inbox=this.recoveryGet<Record<string,unknown>>('voice.inbox',key),{audio:_audio,...metadata}=message;
        if(inbox)this.recoveryPut('voice.inbox',key,sessionId,{...inbox,message:metadata,status:'applied',archived:true});
        this.recoveryPut('voice.receipt',key,sessionId,{payloadHash,archived:true});
      }
      const job=this.recoveryGet<Record<string,any>>('voice.job',responseId);
      if(job){const {audio:_audio,...message}=job.message,{review:_review,...recognized}=job.recognized??{};this.recoveryPut('voice.job',responseId,sessionId,{...job,message:{...message,audioArchived:true},recognized:{...recognized,text:source.text,reviewId:source.review.id}});}
      this.db.exec('RELEASE compact_voice_input');
    }catch(error){this.db.exec('ROLLBACK TO compact_voice_input');this.db.exec('RELEASE compact_voice_input');throw error;}
  }

  recoveryCompactVoiceOutput(sessionId:string,responseId:string):void {
    const completed=this.recoveryGet('voice.completed',responseId),job=this.recoveryGet<{status:string}>('voice.job',responseId);if(!completed&&job?.status!=='cancelled')return;
    this.db.exec('SAVEPOINT compact_voice_output');
    try{
      const rows=this.db.prepare("SELECT key,payload FROM conversation_recovery WHERE kind='voice.event' AND session_id=? AND json_extract(payload,'$.responseId')=? ORDER BY updated_at,key").all(sessionId,responseId);
      const attempts=new Map<number,Record<string,unknown>>();
      for(const row of rows){const event=JSON.parse(String(row.payload));if(event.type==='transcript'&&event.role==='assistant')attempts.set(Number(event.recoveryAttempt)||1,event);}
      this.db.prepare("DELETE FROM conversation_recovery WHERE session_id=? AND kind IN ('voice.event','voice.chunk') AND json_extract(payload,'$.responseId')=?").run(sessionId,responseId);
      for(const [attempt,event] of attempts)this.recoveryPut('voice.attempt-output',`${responseId}:${attempt}`,sessionId,{responseId,attempt,text:event.text,segments:event.segments});
      this.db.exec('RELEASE compact_voice_output');
    }catch(error){this.db.exec('ROLLBACK TO compact_voice_output');this.db.exec('RELEASE compact_voice_output');throw error;}
  }

  recoveryPrune(retainMs:number):void {
    // Never expire an open conversation or a cancellation fence. Originals,
    // ASR evidence, memory, persona and owner configuration are separate tables.
    this.db.prepare(`DELETE FROM conversation_recovery WHERE (kind='voice.chunk' OR (kind='voice.event' AND json_extract(payload,'$.type')='audio'))
      AND updated_at < ? AND (EXISTS(SELECT 1 FROM conversation_sessions s WHERE s.session_id=conversation_recovery.session_id AND s.ended_at IS NOT NULL)
      OR EXISTS(SELECT 1 FROM conversation_recovery ended WHERE ended.kind='voice.ended' AND ended.key=conversation_recovery.session_id))`)
      .run(Date.now()-retainMs);
  }

  recoveryList<T>(kind: string, sessionId?: string): Array<{key:string;sessionId:string;value:T}> {
    const rows = sessionId === undefined
      ? this.db.prepare('SELECT key,session_id,payload FROM conversation_recovery WHERE kind=? ORDER BY updated_at,key').all(kind)
      : this.db.prepare('SELECT key,session_id,payload FROM conversation_recovery WHERE kind=? AND session_id=? ORDER BY updated_at,key').all(kind,sessionId);
    return rows.map(row=>({key:String(row.key),sessionId:String(row.session_id),value:JSON.parse(String(row.payload)) as T}));
  }

  recoveryUtterance<T>(sessionId:string,utteranceId:string):Array<T> {
    return this.db.prepare("SELECT payload FROM conversation_recovery WHERE kind='voice.input' AND session_id=? AND json_extract(payload,'$.utteranceId')=? ORDER BY updated_at,key")
      .all(sessionId,utteranceId).map(row=>JSON.parse(String(row.payload)) as T);
  }

  recoveryPut(kind: string, key: string, sessionId: string, value: unknown, immutable = false): boolean {
    const payload = JSON.stringify(value);
    const previous = this.db.prepare('SELECT payload FROM conversation_recovery WHERE kind=? AND key=?').get(kind,key);
    if (immutable && previous) {
      if (previous.payload !== payload) throw Error('同一送达标识不能用于不同内容');
      return false;
    }
    const savedSettings=this.getState('sumoer.conversation-recovery.settings.v1');
    const maximum = savedSettings?Number(JSON.parse(savedSettings).maxStorageMiB)*1024*1024:Number(process.env.SUMOER_RECOVERY_MAX_BYTES) || 256 * 1024 * 1024;
    const used = Number(this.db.prepare('SELECT bytes FROM conversation_recovery_usage WHERE id=1').get()!.bytes);
    if (used + Buffer.byteLength(payload) - (previous ? Buffer.byteLength(String(previous.payload)) : 0) > maximum) throw Error('对话恢复存储已满，已保留原内容并暂停接收');
    this.db.prepare('INSERT INTO conversation_recovery VALUES (?,?,?,?,?) ON CONFLICT(kind,key) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at')
      .run(kind,key,sessionId,payload,Date.now());
    return true;
  }

  getState(key: string): string | undefined {
    const row = this.db
      .prepare("SELECT value FROM app_state WHERE key = ?")
      .get(key) as { value?: string } | undefined;
    return row?.value;
  }

  growthStories(kind?:'growth'|'memory', before?:number, limit?:number) {
    return readGrowthStories(this.db,kind,before,limit);
  }

  growthActivity(kind:'memory'|'growth', before?:number, limit?:number) {
    return readGrowthActivity(this.db,kind,before,limit);
  }

  private readMemoryLedgerRevision(): number {
    const row=this.db.prepare('SELECT revision FROM memory_ledger_revision WHERE singleton=1').get();
    if(!row)throw Error('记忆账本版本无法读取');
    return Number(row.revision);
  }

  readMemoryLedgerSnapshot(): {value:string|undefined;revision:number} {
    // Always touch SQLite first: external writes and closed/failed DBs cannot
    // be hidden by an in-process cache. Parsed ledgers are never shared.
    const revision=this.readMemoryLedgerRevision();
    const cacheable=this.db.isTransaction===false;
    if(cacheable&&this.cachedMemoryLedgerRevision===revision)
      return {value:this.cachedMemoryLedgerValue,revision};
    const row=this.db.prepare("SELECT revision, (SELECT value FROM app_state WHERE key='sumoer.memory-ledger.v2') AS value FROM memory_ledger_revision WHERE singleton=1").get()!;
    const snapshot={value:row.value==null?undefined:String(row.value),revision:Number(row.revision)};
    // Uncommitted revisions can be reused after rollback; never cache them.
    if(cacheable){
      this.cachedMemoryLedgerRevision=snapshot.revision;
      this.cachedMemoryLedgerValue=snapshot.value;
    }
    return snapshot;
  }

  /** A conflict requires callers to reread and recompute, never blindly overwrite. */
  commitMemoryLedger(expectedRevision:number,value:string,entries:Array<{key:string;value:string}>=[],logs:NewMemoryReconciliationLog[]=[]):void {
    this.db.exec('SAVEPOINT memory_ledger_commit');
    try {
      if(this.readMemoryLedgerRevision()!==expectedRevision)throw Error('记忆账本版本冲突');
      if(entries.some(entry=>entry.key==='sumoer.memory-ledger.v2'||entry.key==='sumoer.owner-prompt.v1'))throw Error('账本事务附属状态越界');
      this.setState('sumoer.memory-ledger.v2',value);
      for(const entry of entries)this.setState(entry.key,entry.value);
      for(const log of logs)this.appendMemoryReconciliationLog(log);
      this.db.exec('RELEASE memory_ledger_commit');
    }catch(error){this.db.exec('ROLLBACK TO memory_ledger_commit; RELEASE memory_ledger_commit');throw error;}
  }

  setState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_state(key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      )
      .run(key, value);
  }

  /** One authority transition: ledger, history, receipts and outbox share a commit. */
  setStatesAtomic(entries: Array<{key: string; value: string}>, logs: NewMemoryReconciliationLog[] = []): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const entry of entries) this.setState(entry.key, entry.value);
      for (const log of logs) this.appendMemoryReconciliationLog(log);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  claimState(key: string, value: string): boolean {
    const result = this.db
      .prepare("INSERT OR IGNORE INTO app_state(key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)")
      .run(key, value);
    return Number(result.changes) === 1;
  }

  clearState(key: string, value: string): void {
    this.db.prepare("DELETE FROM app_state WHERE key = ? AND value = ?").run(key, value);
  }

  saveTurnLatency(log: TurnLatency): void {
    this.db.prepare(`
      INSERT INTO turn_latency_logs(
        response_id, session_id, channel, provider, asr_ms, memory_recall_ms, model_open_ms,
        model_first_token_ms, first_text_sent_ms, first_text_rendered_ms,
        tts_first_audio_ms, first_playback_ms, total_ms, web_search_used, search_json,
        client_speech_end_to_playback_ms, client_playback_evidence
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(response_id) DO UPDATE SET
        provider = COALESCE(excluded.provider, turn_latency_logs.provider),
        asr_ms = COALESCE(excluded.asr_ms, turn_latency_logs.asr_ms),
        memory_recall_ms = COALESCE(excluded.memory_recall_ms, turn_latency_logs.memory_recall_ms),
        model_open_ms = COALESCE(excluded.model_open_ms, turn_latency_logs.model_open_ms),
        model_first_token_ms = COALESCE(excluded.model_first_token_ms, turn_latency_logs.model_first_token_ms),
        first_text_sent_ms = COALESCE(excluded.first_text_sent_ms, turn_latency_logs.first_text_sent_ms),
        first_text_rendered_ms = COALESCE(excluded.first_text_rendered_ms, turn_latency_logs.first_text_rendered_ms),
        tts_first_audio_ms = COALESCE(excluded.tts_first_audio_ms, turn_latency_logs.tts_first_audio_ms),
        first_playback_ms = COALESCE(excluded.first_playback_ms, turn_latency_logs.first_playback_ms),
        client_speech_end_to_playback_ms = COALESCE(turn_latency_logs.client_speech_end_to_playback_ms, excluded.client_speech_end_to_playback_ms),
        client_playback_evidence = COALESCE(turn_latency_logs.client_playback_evidence, excluded.client_playback_evidence),
        total_ms = COALESCE(excluded.total_ms, turn_latency_logs.total_ms),
        web_search_used = excluded.web_search_used,
        search_json = COALESCE(excluded.search_json, turn_latency_logs.search_json)
    `).run(
      log.responseId, log.sessionId, log.channel, log.provider || null, log.asrMs ?? null,
      log.memoryRecallMs ?? null, log.modelOpenMs ?? null, log.modelFirstTokenMs ?? null,
      log.firstTextSentMs ?? null, log.firstTextRenderedMs ?? null,
      log.ttsFirstAudioMs ?? null, log.firstPlaybackMs ?? null, log.totalMs ?? null,
      log.webSearchUsed ? 1 : 0,
      log.search ? JSON.stringify(log.search) : null,
      log.clientSpeechEndToPlaybackMs ?? null, log.clientPlaybackEvidence ?? null,
    );
  }

  updateTurnLatencyClient(
    responseId: string,
    timing: Pick<TurnLatency, "firstTextRenderedMs" | "firstPlaybackMs" | "clientSpeechEndToPlaybackMs" | "clientPlaybackEvidence">,
  ): void {
    this.db.prepare(`
      UPDATE turn_latency_logs SET
        first_text_rendered_ms = COALESCE(?, first_text_rendered_ms),
        first_playback_ms = COALESCE(?, first_playback_ms),
        client_speech_end_to_playback_ms = COALESCE(client_speech_end_to_playback_ms, ?),
        client_playback_evidence = COALESCE(client_playback_evidence, ?)
      WHERE response_id = ?
    `).run(timing.firstTextRenderedMs ?? null, timing.firstPlaybackMs ?? null,
      timing.clientSpeechEndToPlaybackMs ?? null, timing.clientPlaybackEvidence ?? null, responseId);
  }

  listTurnLatencies(limit = 100): TurnLatency[] {
    const rows = this.db.prepare(`
      SELECT * FROM turn_latency_logs ORDER BY created_at DESC, response_id DESC LIMIT ?
    `).all(Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
    const optionalNumber = (value: unknown) => value == null ? undefined : Number(value);
    return rows.map((row) => ({
      responseId: String(row.response_id),
      sessionId: String(row.session_id),
      channel: row.channel as TurnLatency["channel"],
      provider: row.provider ? String(row.provider) : undefined,
      asrMs: optionalNumber(row.asr_ms),
      memoryRecallMs: optionalNumber(row.memory_recall_ms),
      modelOpenMs: optionalNumber(row.model_open_ms),
      modelFirstTokenMs: optionalNumber(row.model_first_token_ms),
      firstTextSentMs: optionalNumber(row.first_text_sent_ms),
      firstTextRenderedMs: optionalNumber(row.first_text_rendered_ms),
      ttsFirstAudioMs: optionalNumber(row.tts_first_audio_ms),
      firstPlaybackMs: optionalNumber(row.first_playback_ms),
      clientSpeechEndToPlaybackMs: optionalNumber(row.client_speech_end_to_playback_ms),
      clientPlaybackEvidence: row.client_playback_evidence === 'device-playback-head' ? 'device-playback-head' : undefined,
      totalMs: optionalNumber(row.total_ms),
      webSearchUsed: Boolean(row.web_search_used),
      search: parseSearchResult(row.search_json),
      createdAt: String(row.created_at),
    }));
  }

  appendTtsSegmentLog(log: NewTtsSegmentLog): number {
    const text = log.text?.trim();
    const textHash = log.textHash || (text ? createHash("sha256").update(text, "utf8").digest("hex") : undefined);
    const textLength = log.textLength ?? (text ? text.length : undefined);
    const result = this.db.prepare(`
      INSERT INTO tts_segment_logs(
        response_id, sequence, event, text_length, text_hash, audio_bytes, error, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))
    `).run(
      log.responseId,
      log.sequence,
      log.event,
      textLength ?? null,
      textHash ?? null,
      log.audioBytes ?? null,
      log.error ? log.error.slice(0, 500) : null,
      log.createdAt ?? null,
    );
    return Number(result.lastInsertRowid);
  }

  listTtsSegmentLogs(limit = 100, responseId?: string): TtsSegmentLog[] {
    const bounded = Math.min(Math.max(limit, 1), 500);
    const rows = responseId === undefined
      ? this.db.prepare("SELECT * FROM tts_segment_logs ORDER BY id DESC LIMIT ?").all(bounded)
      : this.db.prepare("SELECT * FROM tts_segment_logs WHERE response_id = ? ORDER BY id DESC LIMIT ?").all(responseId, bounded);
    const optionalNumber = (value: unknown) => value == null ? undefined : Number(value);
    return (rows as Array<Record<string, unknown>>).map((row) => ({
      id: Number(row.id),
      responseId: String(row.response_id),
      sequence: Number(row.sequence),
      event: row.event as TtsSegmentEvent,
      textLength: optionalNumber(row.text_length),
      textHash: row.text_hash == null ? undefined : String(row.text_hash),
      audioBytes: optionalNumber(row.audio_bytes),
      error: row.error == null ? undefined : String(row.error),
      createdAt: String(row.created_at),
    }));
  }

  appendMemoryReconciliationLog(log: NewMemoryReconciliationLog): number {
    const result = this.db.prepare(`
      INSERT INTO memory_reconciliation_logs(
        run_id, session_id, candidate_fingerprint, candidate_kind, candidate_title, candidate_content,
        matched_memories_json, decision, target_memory_id, reason, before_json, after_json,
        result_memory_id, provider, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      log.runId, log.sessionId || null, log.candidateFingerprint, log.candidateKind, log.candidateTitle, log.candidateContent,
      JSON.stringify(log.matchedMemories || []), log.decision, log.targetMemoryId || null, log.reason,
      log.before === undefined ? null : JSON.stringify(log.before),
      log.after === undefined ? null : JSON.stringify(log.after),
      log.resultMemoryId || null, log.provider || null, log.status,
    );
    return Number(result.lastInsertRowid);
  }

  listMemoryReconciliationLogs(limit = 100, beforeId?: number, sessionId?: string): {
    logs: MemoryReconciliationLog[]; total: number; hasMore: boolean; nextBeforeId?: number;
  } {
    const bounded = Math.min(Math.max(limit, 1), 200);
    const rows = sessionId
      ? beforeId === undefined
        ? this.db.prepare("SELECT * FROM memory_reconciliation_logs WHERE session_id = ? ORDER BY id DESC LIMIT ?").all(sessionId, bounded)
        : this.db.prepare("SELECT * FROM memory_reconciliation_logs WHERE session_id = ? AND id < ? ORDER BY id DESC LIMIT ?").all(sessionId, beforeId, bounded)
      : beforeId === undefined
        ? this.db.prepare("SELECT * FROM memory_reconciliation_logs ORDER BY id DESC LIMIT ?").all(bounded)
        : this.db.prepare("SELECT * FROM memory_reconciliation_logs WHERE id < ? ORDER BY id DESC LIMIT ?").all(beforeId, bounded);
    const logs = (rows as Array<Record<string, unknown>>).map((row) => this.mapReconciliationLog(row));
    const count = (sql: string, ...params: Array<string | number>) =>
      Number((this.db.prepare(sql).get(...params) as { count?: number } | undefined)?.count || 0);
    const total = sessionId
      ? count("SELECT COUNT(*) AS count FROM memory_reconciliation_logs WHERE session_id = ?", sessionId)
      : count("SELECT COUNT(*) AS count FROM memory_reconciliation_logs");
    const nextBeforeId = logs.at(-1)?.id;
    const remaining = nextBeforeId
      ? sessionId
        ? count("SELECT COUNT(*) AS count FROM memory_reconciliation_logs WHERE session_id = ? AND id < ?", sessionId, nextBeforeId)
        : count("SELECT COUNT(*) AS count FROM memory_reconciliation_logs WHERE id < ?", nextBeforeId)
      : 0;
    return { logs, total, hasMore: remaining > 0, ...(remaining > 0 && nextBeforeId ? { nextBeforeId } : {}) };
  }

  private mapReconciliationLog(row: Record<string, unknown>): MemoryReconciliationLog {
    const parse = (value: unknown, fallback: unknown) => {
      if (typeof value !== "string" || !value) return fallback;
      try { return JSON.parse(value); } catch { return fallback; }
    };
    return {
      id: Number(row.id), runId: String(row.run_id), sessionId: row.session_id ? String(row.session_id) : undefined,
      candidateFingerprint: String(row.candidate_fingerprint),
      candidateKind: row.candidate_kind as MemoryReconciliationLog["candidateKind"],
      candidateTitle: String(row.candidate_title), candidateContent: String(row.candidate_content),
      matchedMemories: parse(row.matched_memories_json, []) as unknown[],
      decision: row.decision as MemoryReconciliationDecision,
      targetMemoryId: row.target_memory_id ? String(row.target_memory_id) : undefined,
      reason: String(row.reason), before: parse(row.before_json, undefined), after: parse(row.after_json, undefined),
      resultMemoryId: row.result_memory_id ? String(row.result_memory_id) : undefined,
      provider: row.provider ? String(row.provider) : undefined,
      status: row.status as MemoryReconciliationLog["status"], createdAt: String(row.created_at),
    };
  }

  close(): void {
    this.db.close();
  }
}
