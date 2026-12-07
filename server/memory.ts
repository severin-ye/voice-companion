import {literalColorFrame,eligibleLiteralPreference} from './memory/literal-query.js';
import type { CompanionGrowth } from './growth/service.js';
import {MemoryProtection} from "./memory/protected.js";
import {currentMemoryPolicyTexts} from "./memory/policy-revision.js";
import { defaultPromptText, promptText } from "../shared/prompt-runtime.js";
import {learnAsrConfirmation} from './asr-confirmation.js';
import { MEMORY_DATES_KEY, readMemoryDates, memoryListDates, projectMemoryDates, sortMemoryList } from './memory/sorting.js';
import type { MemoryListOptions } from './memory/types.js';
import {DeepMemoryConsolidation} from './memory/consolidation-service.js';
import {hydrateMemoryTurns,assertMemorySourcesEligible,factualMemoryTurns} from './memory/asr-source-policy.js';
import {readRecognitionEvidence} from './asr-evidence.js';
import {SOURCE_COMPILATION_SYSTEM,SOURCE_VERIFICATION_SYSTEM,parseSourceCompilation,constrainMaintenanceCompilation,claimHasMemoryValue,adoptedCommunicationAnchors,currentAdoptedGuidance,type SourceCompilation,type SourceClaim} from './memory/source-compiler.js';
import {assessMemoryAdmission,explicitCommunicationDirective,buildContextualColorPreference,buildLiteralPreference} from './memory/admission.js';
import {sameMemoryProposition,propositionMetadata} from './memory/proposition.js';
import {withUsageContext} from './usage.js';
import {OwnerPromptStore} from './owner-prompt.js';
import { readLedger, parseMemorySemantics, appendRecord, deriveRecord, sourcesFor, adoptedUserContentSources, mergeSources, recallEligible, dreamSegments, sourceFidelityProblem, commitLedger, type MemoryRecord } from "./memory/evidence.js";
import { resolveContextualPreferenceCorrection, memoryConversationFeedback as memoryWriteFeedback, memoryConversationQuestion, memoryWriteReceipt, type MemoryWriteReceipt, type MemoryWriteIssue } from "../shared/memory-write.js";
import type { MemoryCardText, MemoryKind, MemoryRecall, MemoryRevision, MemoryView, OrganizedMemoryCard, ExplicitMemoryResult } from "./memory/types.js";
import { parseMemoryCardText, serializeMemoryCardText, createMemoryFingerprint, normalizeMemoryIdentity, isChineseMemoryCard, normalizeMemoryHistory, annotateMemoryIssues, sortMemoriesNewestFirst } from "./memory/cards.js";
import { applicableMemoryRules, memoryWriteProblem, classifyMemoryKind, resolveMemoryKind, isExplicitMemoryRequest, isMemoryStatusQuestion, parseImportedMemoryCards, shouldConsiderLongTermMemory, parseDreamCandidateRecords, auditDreamCandidates, validateMemoryWrite, MEMORY_WRITE_RULES_SYSTEM, parseMemoryWritePermission } from "./memory/rules.js";
import { queryMemories, memoryQueryWorlds, mergeMemoryQueryResults } from "./memory/query.js";
import { memoryRelevance, validSources, sexualizedRoleMemory } from "./memory/policy.js";
import type { MemoryQueryResult } from "./memory/query.js";
import { buildDreamTranscript, type DreamTurn } from "./memory/dream-evidence.js";
export * from "./memory/types.js";
export * from "./memory/cards.js";
export * from "./memory/rules.js";
export type { MemoryQueryResult } from "./memory/query.js";

import { readFileSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
const exactMemoryHash=(text:string)=>createHash('sha256').update(text).digest('hex');
import { Memory } from "mem0ai/oss";
import { createSeedFingerprint, shouldImportSeed } from "../shared/seed.js";
import { ArkMultimodalEmbeddings } from "./ark-embedder.js";
import { buildMem0Config, memoryProvider } from "./memory-config.js";
import type { ConversationStore } from "./store.js";
import { completeChat } from "./chat.js";
import { DEFAULT_STANDING_CONTEXT, getDefaultStandingContext, type StandingContext } from "../shared/persona.js";
import {
  buildReconciliationInput,
  MEMORY_RECONCILIATION_SYSTEM,
  parseReconciliationDecision,
  type ReconciliationCard,
  type ReconciliationDecision,
} from "./memory-reconciler.js";

const USER_ID = "severin";
const AGENT_ID = "sumoer";
export class MemoryRuleRejectionError extends Error {
  readonly code = "memory_rule_rejected";
}
const SEED_STATE_KEY = "mem0.seed.fingerprint";

const STANDING_CONTEXT_STATE_KEY = "sumoer.standing-context.v1";
export function parseStandingContext(value?: string): StandingContext {
  if (!value) return { ...getDefaultStandingContext() };
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    const personality = typeof parsed.personality === "string" && parsed.personality.trim()
      ? parsed.personality.trim().slice(0, 800) : getDefaultStandingContext().personality;
    const relationship = typeof parsed.relationship === "string" && parsed.relationship.trim()
      ? parsed.relationship.trim().slice(0, 800) : getDefaultStandingContext().relationship;
    return {
      personality,
      relationship,
      ...(typeof parsed.updatedAt === "string" ? { updatedAt: parsed.updatedAt } : {}),
    };
  } catch {
    return { ...getDefaultStandingContext() };
  }
}

const MEMORY_EXTRACTION_SYSTEM = defaultPromptText("memory.extraction");

const MEMORY_IMPORT_SYSTEM = defaultPromptText("memory.import");

const CURRENT_TURN_GROUNDING_SYSTEM = defaultPromptText("memory.grounding");

export async function memoryBestEffort<T>(
  action: () => Promise<T>,
  fallback: T,
  report: (message: string) => void,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    report(error instanceof Error ? error.message : String(error));
    return fallback;
  }
}

export function startBackgroundMemoryWrite(
  action: () => Promise<unknown>,
  report: (message: string) => void = (message) =>
    console.warn(`Mem0 后台写入失败：${message}`),
): void {
  void Promise.resolve()
    .then(action)
    .catch((error) => report(error instanceof Error ? error.message : String(error)));
}

function splitSeed(content: string): string[] {
  return content
    .split(/\n---\s*\n/g)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 20);
}

export class SumoerMemory {
  growth?: CompanionGrowth;
  private readonly memory?: Memory;
  private readonly protection: MemoryProtection;
  get heldMemoryCount(): number { return this.protection.count; }
  private readonly completeChatFn: typeof completeChat;
  private readonly sourceCompilation: boolean;
  private deepConsolidation?: DeepMemoryConsolidation;
  private errorMessage?: string;
  private probePromise?: Promise<void>;
  private probeStartedAt = 0;
  private probeInFlight = false;
  private readonly env: NodeJS.ProcessEnv;
  private writes: Promise<unknown> = Promise.resolve();
  private writeOperations=0;
  private dreamWrites = new Map<string, Promise<MemoryWriteReceipt>>();
  private turnWrites = new Map<string, Promise<MemoryWriteReceipt>>();
  private sessionPreparations = new Map<string, Promise<unknown>>();
  private preparationWrites = new Map<string, Promise<{receipt?:MemoryWriteReceipt;systemContext?:string;feedback?:string}>>();

  // ponytail: one writer for this desktop account; use per-account queues only if it becomes multi-user.
  private serializeWrite<T>(action: () => Promise<T>): Promise<T> {
    this.writeOperations++;
    const next = this.writes.then(action).finally(()=>{this.writeOperations--;});
    this.writes = next.catch(() => undefined);
    return next;
  }

  /** Use the existing single writer queue; snapshots never create a second lock order. */
  withSnapshotBarrier<T>(action: () => Promise<T>): Promise<T> {
    return this.serializeWrite(action);
  }

  /** Sync receipts share normal CRUD, dreams and snapshot ordering. */
  withSyncBarrier<T>(action: () => Promise<T>): Promise<T> { return this.serializeWrite(action); }

  readSyncRecord(id: string): MemoryRecord | undefined { return readLedger(this.store).records[id]; }

  private consolidationBusy(): boolean {
    try {const active=JSON.parse(this.store.getState('lan.active.sessions.v1')||'[]');return !Array.isArray(active)||active.length>0;} catch {return true;}
  }

  private consolidationService(): DeepMemoryConsolidation {
    if(!this.memory)throw new Error('Mem0 尚未配置，全库整理保留待恢复');
    return this.deepConsolidation ||= new DeepMemoryConsolidation({store:this.store,backend:this.memory,
      withBarrier:fn=>this.withSyncBarrier(fn),busy:()=>this.consolidationBusy(),
      policyRevision:()=>createHash('sha256').update(JSON.stringify({policy:'incremental-target-v2',templates:currentMemoryPolicyTexts(),source:promptText("memory.source-compilation", { "AGE_SCOPE_RULE": promptText("memory.age-scope") }),verification:promptText("memory.source-verification", { "SOURCE_COMPILATION_SYSTEM": promptText("memory.source-compilation", { "AGE_SCOPE_RULE": promptText("memory.age-scope") }) }),
        owner:new OwnerPromptStore(this.store).read().revision,rules:Object.values(readLedger(this.store).records).filter(r=>r.kind==='rule'&&r.status==='current').map(r=>[r.id,r.version,r.memory])})).digest('hex'),
      planSourceRepair:input=>this.planSourceRepair(input),
      complete:async(system,user)=>(await this.completeChatFn({requested:memoryProvider(this.env),system,user,webSearch:false,env:this.env})).text,
      allowed:(card,metadata)=>this.allowedByStoredRules(card,{...metadata,contextTurns:card.facts.flatMap(f=>f.sources.map(s=>({id:s.turnId,sessionId:s.sessionId,role:s.role,content:s.original}))),evidence:card.facts.flatMap(f=>f.sources.map(s=>s.quote))}),
      sourcesCurrent:(turns,bases)=>{
        try{
          assertMemorySourcesEligible(this.store,{sources:bases.flatMap(r=>r.sources)});
          const hydrated=hydrateMemoryTurns(this.store,turns);
          if(hydrated.some((t,i)=>JSON.stringify(t.recognition)!==JSON.stringify(turns[i].recognition)))return false;
        }catch{return false;}
        const archive:Record<string,any>=JSON.parse(this.store.getState('mem0.source-archive.v1')||'{}');
        return turns.every(turn=>{
          const actual=turn.sessionId?this.store.listSessionTurns(turn.sessionId).find(t=>t.id===turn.id&&t.role===turn.role):undefined;
          if(actual)return actual.content===turn.content;
          if(archive[String(turn.id)]?.turn)return archive[String(turn.id)].turn.content===turn.content;
          // Imported and authenticated manual/confirmation originals already have
          // immutable provenance in the version-checked authority, not in voice turns.
          return bases.some(r=>r.sources.some(s=>s.turnId===turn.id&&s.sessionId===turn.sessionId&&s.role===turn.role&&s.original===turn.content)
            ||Array.isArray(r.metadata.contextTurns)&&(r.metadata.contextTurns as DreamTurn[]).some(t=>t.id===turn.id&&t.role===turn.role&&t.content===turn.content));
        });
      },
      related:async record=>(await withUsageContext({stage:'memory.related'},()=>this.memory!.search(record.memory,{topK:50,filters:{user_id:USER_ID,agent_id:AGENT_ID}}))).results?.flatMap(r=>r.id?[r.id]:[])||[],
    });
  }

  memoryConsolidationStatus() {return this.consolidationService().status();}
  async previewMemoryConsolidation(ids:string[]) {
    if(!ids.length||ids.length>12||new Set(ids).size!==ids.length)throw new Error('每次完整来源预审需要1至12个不同目标');
    const ledger=readLedger(this.store),records=ids.map(id=>ledger.records[id]);
    if(records.some(r=>!r||['retracted','superseded'].includes(r.status)))throw new Error('预审目标不存在、已撤回或归档');
    return this.consolidationService().review(records.filter(record=>!this.protection.isHeld(record.id)));
  }
  async applyMemoryConsolidation(id:string){return this.consolidationService().apply(id);}
  async runMemoryConsolidation(options:{maxGroups?:number;maxRecords?:number;retryFailed?:boolean}={}) {
    if(!this.available||!this.sourceCompilation)return;
    return withUsageContext({trigger:'consolidation',stage:'memory.consolidation',sessionId:undefined,responseId:undefined},()=>this.consolidationService().runBatch(options));
  }
  async undoMemoryConsolidation(id:string){return this.consolidationService().undo(id);}

  /** Recover only an operation marker and exact target text, never an inferred matching edit. */
  async recoverSyncOperation(id: string, operationId: string, baseVersion: number, text?: string): Promise<MemoryRecord | undefined> {
    if (!this.memory) throw new Error("Mem0 尚未配置");
    let record = this.readSyncRecord(id);
    if (record?.metadata.syncOperationId === operationId && record.version === baseVersion + 1) {
      if (record.status === 'retracted') await this.memory.delete(id);
      return record;
    }
    if (!text || record?.version !== baseVersion || record.status === 'retracted') return undefined;
    const actual = await this.memory.get(id);
    if (actual?.id !== id || actual.metadata?.syncOperationId !== operationId || actual.memory !== text) return undefined;
    await this.captureRecord(id);
    record = this.readSyncRecord(id);
    return record?.metadata.syncOperationId === operationId && record.version === baseVersion + 1 ? record : undefined;
  }

  constructor(
    private readonly store: ConversationStore,
    private readonly seedPath: string,
    env: NodeJS.ProcessEnv,
    dependencies: { memory?: Memory; completeChat?: typeof completeChat; sourceCompilation?:boolean } = {},
  ) {
    this.protection = new MemoryProtection(env);
    this.store = this.protection.protectStore(store);
    this.sourceCompilation=dependencies.sourceCompilation!==false;
    this.env = { ...env };
    const memoryModel = dependencies.completeChat || completeChat;
    this.completeChatFn = input => withUsageContext(input.usageStage?{stage:input.usageStage}:{},()=>memoryModel({...input,workload:'memory'}));
    if (dependencies.memory) {
      this.memory = this.protection.protectBackend(dependencies.memory);
      return;
    }
    const apiKey = env.ARK_API_KEY?.trim();
    const embeddingModel = env.ARK_EMBEDDING_MODEL?.trim();
    if (!apiKey || !embeddingModel) return;

    const embedder = new ArkMultimodalEmbeddings(
      apiKey,
      embeddingModel,
      env.ARK_BASE_URL,
    );
    this.memory = this.protection.protectBackend(new Memory(buildMem0Config(env, embedder)));
  }

  get available(): boolean {
    return Boolean(this.memory);
  }

  get operational(): boolean {
    return this.available && !this.errorMessage;
  }

  get lastError(): string | undefined {
    return this.errorMessage;
  }

  private getMinorRoleRecord(records = Object.values(readLedger(this.store).records)){
    return records.find(record=>{
      if(record.world!=='fictional'||!['assistant','story_character'].includes(record.subject)||!['direct','confirmed'].includes(record.evidenceStatus)||!record.sources.length||!/(?:生日|出生)/u.test(record.memory))return false;
      const match=record.memory.match(/(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})/u);if(!match)return false;
      const born=Date.UTC(Number(match[1]),Number(match[2])-1,Number(match[3]));const adult=Date.UTC(Number(match[1])+18,Number(match[2])-1,Number(match[3]));
      return Number(match[1])>=1900&&born<=Date.now()&&adult>Date.now();
    });
  }

  getStandingContext(): StandingContext {
    const allRecords=Object.values(readLedger(this.store).records);
    const minorRole=this.getMinorRoleRecord(allRecords);
    const historicalProfile=(r:MemoryRecord)=>/(?:仅|只).{0,8}(?:历史|旧)|不再作为当前(?:生日|年龄|资料|设定)/u.test(r.memory);
    const records = allRecords.filter(record =>
      (record.priority === 'P0' || record.priority === 'P1' && record.lifecycle === 'durable') && record.category === 'communication_preference'
      && !(minorRole && (sexualizedRoleMemory(record.memory) || validSources(record.sources).some(source=>sexualizedRoleMemory('角色：'+source.original))))
      && ['direct','confirmed'].includes(record.evidenceStatus) && record.sources.length && recallEligible({...record}))
      .sort((a,b)=>a.priority.localeCompare(b.priority)||b.recordedAt.localeCompare(a.recordedAt)||b.version-a.version);
    const seen=new Set<string>();
    const unique=records.filter(record=>{const key=normalizeMemoryIdentity(record.memory);if(seen.has(key))return false;seen.add(key);return true;});
    // Durable communication preferences govern how this reply is delivered,
    // even if the current topic does not repeat their keywords. P1 gets its own
    // smaller budget, so it cannot displace core P0 boundaries or other facts.
    const remaining:Record<string,number>={P0:6000,P1:2000};
    const core:string[]=[];
    for(const record of unique) {
      const line=promptText("memory.memory.01", { "record_id": record.id, "record_version": record.version, "record_priority": record.priority, "record_memory": record.memory });
      if(line.length>remaining[record.priority]) continue;
      core.push(line);remaining[record.priority]-=line.length;
    }
    const roleProfile=allRecords.filter(r=>r.world==='fictional'&&['assistant','story_character'].includes(r.subject)&&r.status==='current'&&!historicalProfile(r)&&['direct','confirmed'].includes(r.evidenceStatus)&&/(?:年龄|生日|出生)/u.test(r.memory)&&recallEligible(r,Date.now(),'fictional'));
    for(const r of roleProfile.slice(0,4))core.push(promptText("memory.memory.02", { "r_id": r.id, "r_version": r.version, "r_memory": r.memory }));
    const growth = this.growth?.standing(text=>!minorRole || !sexualizedRoleMemory(text));
    return {...getDefaultStandingContext(), ...(growth?.length ? {growth} : {}),
      personality: [getDefaultStandingContext().personality, ...core,...(minorRole?[promptText("memory.memory.03", { "minorRole_id": minorRole.id, "minorRole_version": minorRole.version })]:[])].join('\n'),
      ...(minorRole?.status==='current'&&!historicalProfile(minorRole)?{relationship:promptText("memory.memory.04")}:{}),
    };
  }

  /** app_state stores this snapshot atomically in ConversationStore's SQLite database.
   * The vector backend is only the searchable projection; this ledger retains sources and versions. */
  private persistRecord(id: string, memory: string, metadata: Record<string, unknown>): void {
    const ledger = readLedger(this.store);
    const card = parseMemoryCardText(memory);
    const record = deriveRecord(id, memory, resolveMemoryKind(card, metadata.kind), metadata, ledger.records[id]);
    appendRecord(ledger, record);
    commitLedger(this.store, ledger);
  }

  private async captureRecord(id: string): Promise<void> {
    const actual = await this.memory!.get(id);
    if (!actual?.memory) throw new Error('权威记忆记录无法读取实际索引内容');
    if(!['candidate','historical','superseded','retracted'].includes(String(actual.metadata?.status)))assertMemorySourcesEligible(this.store,actual.metadata||{});
    this.persistRecord(id, actual.memory, actual.metadata || {});
    const dates = readMemoryDates(this.store);
    projectMemoryDates(dates, actual, readLedger(this.store).records[id]);
    this.store.setState(MEMORY_DATES_KEY, JSON.stringify(dates));
  }

  /** getAll respects topK: a full bound is ambiguous, so expand before using any result.
   * Include expired rows: Mem0 otherwise prefilters a bounded list and can falsely return a short page.
   * Never interpret a missing response or an exhausted bound as an empty/complete store. */
  private async readAllMemoryRecords() {
    if (!this.memory) throw new Error('Mem0 尚未配置');
    for (let topK = 500; ; topK = Math.min(topK * 2, 10000)) {
      const result = await this.memory.getAll({topK, showExpired:true,
        filters:{user_id:USER_ID,agent_id:AGENT_ID}});
      if (!Array.isArray(result?.results)) throw new Error('无法确认已完整读取记忆：缺少记录列表');
      if (result.results.length < topK) return result;
      if (topK === 10000) throw new Error('记忆达到读取上限，无法确认已完整读取，需分页，未改写');
    }
  }

  /** Run on a controlled copy first. Idempotent; original IDs, metadata, legacy portrait and text are retained.
   * No model/API call is made except local Mem0 getAll. Grow the read bound before accepting a complete result. */
  async upgradeLegacyMemoryRecords(): Promise<{ migrated: number; total: number; schemaVersion: 2 }> {
    return this.serializeWrite(async () => {
      if (!this.memory) throw new Error('Mem0 尚未配置');
      const result = await this.readAllMemoryRecords();
      const ledger = readLedger(this.store);
      let migrated = 0;
      for (const item of result.results || []) {
        if (!item.id || !item.memory || ledger.records[item.id] || this.protection.isHeld(item.id)) continue;
        const metadata = {...item.metadata, evidenceStatus:'legacy', legacyOriginal:structuredClone(item), priority:'P3'};
        appendRecord(ledger, deriveRecord(item.id,item.memory,resolveMemoryKind(parseMemoryCardText(item.memory),item.metadata?.kind),metadata));
        ledger.migratedIds.push(item.id); migrated += 1;
      }
      commitLedger(this.store, ledger);
      const dates = readMemoryDates(this.store);
      for (const item of result.results || []) if (!this.protection.isHeld(item.id)) projectMemoryDates(dates, item, ledger.records[item.id]);
      this.store.setState(MEMORY_DATES_KEY, JSON.stringify(dates));
      return {migrated,total:Object.keys(ledger.records).length,schemaVersion:2 as const};
    });
  }

  async reviewLegacyMemoryRecords(input: {ids: string[]; turns?: DreamTurn[]}): Promise<{reviewed:number;approved:number;rejected:number;unresolved:number}> {
    if(this.sourceCompilation){
      const records=input.ids.filter(id=>!this.protection.isHeld(id)).map(id=>readLedger(this.store).records[id]).filter(r=>r&&!['superseded','retracted'].includes(r.status));
      if(!records.length)return {reviewed:0,approved:0,rejected:0,unresolved:0};
      const sessionIds=[...new Set(records.flatMap(r=>typeof r.metadata.sessionId==='string'?[r.metadata.sessionId]:[]))];
      const plan=await this.planSourceRepair({ids:records.map(r=>r.id),sessionIds});const result=await this.applySourceRepair(plan.id);
      return {reviewed:records.length,approved:Object.keys(result.claimIds).length,rejected:0,unresolved:result.questions.length};
    }

    return this.serializeWrite(async()=>{
      const counts={reviewed:0,approved:0,rejected:0,unresolved:0};
      const records=readLedger(this.store).records;
      for(const id of [...new Set(input.ids)]) {
        const record=records[id];
        if(this.protection.isHeld(id) || !record || record.evidenceStatus!=='legacy' || record.status!=='current') continue;
        const sessionId=typeof record.metadata.sessionId==='string'?record.metadata.sessionId:undefined;
        const turns:DreamTurn[]=hydrateMemoryTurns(this.store,input.turns || (sessionId && typeof this.store.listSessionTurns==='function'?this.store.listSessionTurns(sessionId):[]));
        if(!turns.length) {counts.unresolved++;continue;}
        if(turns.length>300) throw new Error('旧来源审阅每次最多300轮；请按会话提供完整相关turn，不能静默截断');
        const review=await this.completeChatFn({usageStage:'memory.grounding',requested:memoryProvider(this.env),system:promptText("memory.grounding")+promptText("memory.memory.05"),
          user:JSON.stringify({source:'dream',candidate:{id:record.id,memory:record.memory,kind:record.kind,subject:record.subject,world:record.world,category:record.category,validFrom:record.validFrom,validTo:record.validTo},contextTurns:turns.map(turn=>({id:turn.id,sessionId:turn.sessionId,role:turn.role,content:turn.content,createdAt:turn.createdAt,sourceVersion:turn.sourceVersion,playback:turn.playback}))}),webSearch:false,env:this.env});
        const decision=parseMemoryWritePermission(review.text); counts.reviewed++;
        const latest=readLedger(this.store).records[id];
        if(!latest || latest.version!==record.version || latest.status!==record.status){counts.unresolved++;continue;}
        if(!decision.allow) {
          const ledger=readLedger(this.store);
          appendRecord(ledger,{...record,status:'candidate',recordedAt:new Date().toISOString(),metadata:{...record.metadata,status:'candidate',legacyReview:{allow:false,reason:decision.reason}}});
          commitLedger(this.store, ledger); counts.rejected++;continue;
        }
        const parsed=JSON.parse(review.text);
        const evidence=Array.isArray(parsed.evidence)?parsed.evidence.filter((q:unknown):q is string=>typeof q==='string'):[];
        const sources=sourcesFor(evidence,turns,sessionId);
        if(!sources.length || evidence.some((q:string)=>!sources.some(s=>s.quote===q))) {counts.unresolved++;continue;}
        const metadata={...record.metadata,source:'legacy-reviewed',evidence,sources,contextTurns:turns,evidenceStatus:'direct',semanticReviewed:true,
          ...parseMemorySemantics(parsed),priority:parsed.priority || (record.kind==='preference' && /(?:回答|说话|聊天|追问|称呼)/u.test(evidence.join(' ')) ? 'P0' : record.priority),world:parseMemorySemantics(parsed).world||record.world,subject:parseMemorySemantics(parsed).subject||record.subject,legacyReview:{at:new Date().toISOString(),reason:decision.reason}};
        if(!validateMemoryWrite({...parseMemoryCardText(record.memory),kind:record.kind},{...metadata,source:'dream'})) {
          const ledger=readLedger(this.store);
          appendRecord(ledger,{...record,status:'candidate',recordedAt:new Date().toISOString(),metadata:{...record.metadata,status:'candidate',legacyReview:{allow:false,reason:'逐字证据或命题范围校验未通过'}}});
          commitLedger(this.store, ledger);counts.rejected++;continue;
        }
        await this.supplementEvidence(id,metadata);counts.approved++;
      }
      return counts;
    });
  }

  /** Background write path only: at most three related candidates per fresh user source set.
   * Retrieval never promotes evidence and a failed watermark is not retried without new user evidence. */
  private async reviewWithFreshEvidence(user: string, contextTurns: DreamTurn[]): Promise<void> {
    contextTurns=hydrateMemoryTurns(this.store,contextTurns);
    assertMemorySourcesEligible(this.store,{contextTurns,evidence:[user]});
    if(this.sourceCompilation)return; // Avoid whole-card promotion; source plans verify each claim.
    if (!this.memory) return;
    const freshTurns = contextTurns.filter(t => t.role === 'user' && t.content.includes(user)).slice(-1);
    if (!freshTurns.length) return;
    const freshSources = sourcesFor([user], freshTurns);
    await this.serializeWrite(async () => {
      const batchWatermark = createHash('sha256').update(JSON.stringify(freshSources.map(s => [s.sessionId,s.turnId,s.sourceVersion,s.original]))).digest('hex');
      const batchKey = `mem0.evidence-review-batch.v1.${batchWatermark}`;
      if (this.store.getState(batchKey)) return;
      this.store.setState(batchKey, 'attempted');
      const records = Object.values(readLedger(this.store).records).filter(record =>
        !this.protection.isHeld(record.id) && !['retracted','superseded'].includes(record.status) && record.category !== 'rule'
        && (record.status === 'candidate' || ['legacy','inferred','conflicted'].includes(record.evidenceStatus)
          || record.category === 'current_concern' && Boolean(record.reviewAfter && Date.parse(record.reviewAfter) <= Date.now()))
        && memoryRelevance(user, record.memory) > 0).sort((a,b) => memoryRelevance(user,b.memory)-memoryRelevance(user,a.memory));
      let attempted = 0;
      for (const record of records) {
        const newSources = freshSources.filter(s => !record.sources.some(old => old.turnId === s.turnId && old.sessionId === s.sessionId && old.sourceVersion === s.sourceVersion));
        if (!newSources.length) continue;
        const watermark = createHash('sha256').update(JSON.stringify(newSources.map(s => [s.sessionId,s.turnId,s.sourceVersion,s.original]))).digest('hex');
        const attemptKey = `mem0.evidence-review.v1.${record.id}.${watermark}`;
        if (this.store.getState(attemptKey)) continue;
        if (attempted++ >= 3) break;
        this.store.setState(attemptKey, 'attempted');
        const previousReview = record.metadata.evidenceReview as {attempts?:number} | undefined;
        const review = { attempts: (previousReview?.attempts || 0) + 1, watermark, at: new Date().toISOString(), outcome: 'rejected', reason: '' };
        try {
          const response = await this.completeChatFn({usageStage:'memory.grounding',requested:memoryProvider(this.env),system:promptText("memory.grounding") +
            promptText("memory.memory.06"),
            user:JSON.stringify({source:'conversation',candidate:{memory:record.memory,kind:record.kind,world:record.world,subject:record.subject,category:record.category,evidenceStatus:record.evidenceStatus},currentUserText:user,freshUserTurns:freshTurns,contextTurns:freshTurns}),webSearch:false,env:this.env});
          const decision = parseMemoryWritePermission(response.text);
          review.reason = decision.reason;
          if (decision.allow) {
            const parsed = JSON.parse(response.text);
            const evidence = Array.isArray(parsed.evidence) ? parsed.evidence.filter((q:unknown):q is string => typeof q === 'string') : [];
            const sources = sourcesFor(evidence,freshTurns);
            const semantics = parseMemorySemantics(parsed);
            const metadata = {...record.metadata,priority:record.priority,...semantics,status:'current',sources,evidence,contextTurns:freshTurns,source:'conversation',currentUserText:user,semanticReviewed:true,evidenceStatus:'direct',world:record.world,subject:record.subject};
            if (!evidence.length || !validSources(sources).length || evidence.some((q:string) => !sources.some(s => s.quote === q))
              || semantics.world && semantics.world !== record.world || semantics.subject && semantics.subject !== record.subject
              || ['inferred','conflicted'].includes(String(semantics.evidenceStatus))
              || !validateMemoryWrite({...parseMemoryCardText(record.memory),kind:record.kind},metadata)) {
              review.reason = '新原话不完整支持原命题或范围、证据校验失败';
            } else {
              review.outcome = 'approved';
              await this.supplementEvidence(record.id,{...metadata,evidenceReview:review});
              continue;
            }
          }
        } catch (error) { review.outcome = 'failed'; review.reason = error instanceof Error ? error.message : String(error); }
        const ledger = readLedger(this.store);
        const current = ledger.records[record.id];
        if (!current || ['retracted','superseded'].includes(current.status)) continue;
        appendRecord(ledger,{...current,recordedAt:review.at,metadata:{...current.metadata,evidenceReview:review}});
        commitLedger(this.store, ledger);
      }
    });
  }

  private reportError = (message: string): void => {
    this.errorMessage = message;
    console.warn(`Mem0 暂时不可用：${message}`);
  };

  async ensureProbed(): Promise<void> {
    if (!this.memory) return;
    if (!this.probePromise || (!this.operational && !this.probeInFlight && Date.now() - this.probeStartedAt >= 30_000)) {
      this.probeStartedAt = Date.now();
      this.probeInFlight = true;
      this.probePromise = withUsageContext({stage:"embedding.probe"},()=>this.search("记忆连通性检查", 1)).then(() => undefined)
        .finally(() => { this.probeInFlight = false; });
    }
    await this.probePromise;
  }

  async initializeSeed(): Promise<void> {
    await this.ensureProbed();
    if (!this.operational) return;
    await this.importSeed();
  }

  seedStatus(): { imported: boolean; fingerprint: string } {
    const content = readFileSync(this.seedPath, "utf8");
    const fingerprint = createSeedFingerprint(content);
    return {
      imported: !shouldImportSeed(this.store.getState(SEED_STATE_KEY), fingerprint),
      fingerprint,
    };
  }

  async importSeed(): Promise<{ imported: boolean; count: number }> {
    return this.serializeWrite(() => this.importSeedLocked());
  }

  private async importSeedLocked(): Promise<{ imported: boolean; count: number }> {
    if (!this.memory) throw new Error("Mem0 尚未配置：需要 ARK_API_KEY 与 ARK_EMBEDDING_MODEL");

    const content = readFileSync(this.seedPath, "utf8");
    const fingerprint = createSeedFingerprint(content);
    if (!shouldImportSeed(this.store.getState(SEED_STATE_KEY), fingerprint)) {
      return { imported: false, count: 0 };
    }

    const chunks = splitSeed(content);
    const existing = new Set((await this.list()).map((item) => normalizeMemoryIdentity(item.memory)));
    let imported = 0;
    for (const chunk of chunks) {
      const identity = normalizeMemoryIdentity(chunk);
      const card = parseMemoryCardText(chunk);
      const fingerprint = createMemoryFingerprint(chunk);
      if (existing.has(identity)) {
        this.store.setState(`mem0.card.fingerprint.${fingerprint}`, fingerprint);
        continue;
      }
      if (!await this.allowedByStoredRules({ ...card, kind: classifyMemoryKind(card) }, { source: "handoff-seed" })) continue;
      if (!await this.addWithFingerprint(chunk, {
        source: "handoff-seed",
        trusted: true,
        kind: classifyMemoryKind(card),
        status: "current",
      })) continue;
      existing.add(identity);
      imported += 1;
    }
    this.store.setState(SEED_STATE_KEY, fingerprint);
    return { imported: true, count: imported };
  }

  async search(query: string, topK = 8): Promise<string[]> {
    const recall = await this.recall(query, topK);
    return [
      ...recall.facts.map((memory) => `【事实】${memory}`),
      ...recall.preferences.map((memory) => `【偏好】${memory}`),
      ...(recall.interactions || []).map((memory) => `【交互】${memory}`),
    ];
  }

  async queryMemory(query: string, topK = 8, signal?: AbortSignal, scope: {world?:string;sessionId?:string;now?:number} = {}): Promise<MemoryQueryResult> {
    const worlds=scope.world?[scope.world]:memoryQueryWorlds(query);
    const cache=new Map<string,ReturnType<NonNullable<typeof this.memory>['search']>>();
    const backend=this.memory?{search:(text:string,options:{topK:number;filters:Record<string,string>})=>{const key=JSON.stringify([text,options]);let pending=cache.get(key);if(!pending){pending=withUsageContext({stage:'memory.recall',sessionId:scope.sessionId},()=>this.memory!.search(text,options));cache.set(key,pending);}return pending;}}:undefined;
    const authority=readLedger(this.store).records;
    let nonSexualRoleOnly=Boolean(this.getMinorRoleRecord());
    const frame=literalColorFrame(query,true);
    const idle=()=>!this.writeOperations&&!this.turnWrites.size&&!this.dreamWrites.size&&!this.preparationWrites.size&&!this.sessionPreparations.size&&!this.store.nextPendingMemoryInstruction?.();
    if(frame&&worlds.length===1&&worlds[0]==='real'&&idle()){
      // Keep every same-frame record before eligibility: a review or a second
      // current claim blocks shortcut even if normal recall deduplicates it.
      const matches=Object.values(authority).filter(r=>!['superseded','retracted','historical'].includes(r.status)&&literalColorFrame(r.memory)===frame);
      if(matches.length===1&&eligibleLiteralPreference(matches[0])){
        const record=matches[0],subset={[record.id]:record};
        const exact=await queryMemories(undefined,query,topK,signal,subset,{...scope,world:'real',nonSexualRoleOnly});
        if(idle()&&JSON.stringify(readLedger(this.store).records)===JSON.stringify(authority)&&exact.status==='ok'&&exact.sources.length===1&&!exact.review.length&&exact.sources[0].id===record.id)
          return {...exact,exactPreference:{query,id:record.id}};
      }
    }
    const project=(records:typeof authority)=>Promise.all(worlds.map(world=>queryMemories(backend,query,topK,signal,records,{...scope,world,nonSexualRoleOnly})));
    let parts=await project(authority);
    // A write can publish its ledger entry while vector search is in flight.
    // Reproject once against current authority, reusing the exact search promises:
    // evidence, scope and fidelity gates still decide eligibility, never the vector.
    if(!signal?.aborted){
      const latest=readLedger(this.store).records;
      if(JSON.stringify(latest)!==JSON.stringify(authority)){
        nonSexualRoleOnly=Boolean(this.getMinorRoleRecord());
        parts=await project(latest);
      }
    }
    const result=parts.length===1?parts[0]:mergeMemoryQueryResults(parts,topK);
    if (result.status === "error" && !signal?.aborted) this.reportError(result.error || "记忆查询失败");
    if (result.status === "ok" || result.status === "empty") this.errorMessage = undefined;
    if (this.growth && !signal?.aborted && (!scope.world || scope.world === 'real') && topK > 0 && topK <= 50) {
      const found = this.growth.recall(query, topK, text=>!nonSexualRoleOnly || !sexualizedRoleMemory(text));
      if (found.length) {
        const sources: import('./memory/query.js').MemoryQuerySource[] = found.map(record=>{
          const previous = this.growth!.previous(record);
          const prior = previous && (!nonSexualRoleOnly || !sexualizedRoleMemory(previous.content))
            ? '（此前看法：'+previous.content+'）' : '';
          return {
            id:record.id, kind:'interaction' as const, memory:record.content+prior,
            source:'growth', subject:'assistant', world:'real', recordedAt:record.createdAt,
            evidence:record.sources.filter(s=>s.role==='assistant' && (!nonSexualRoleOnly || !sexualizedRoleMemory(s.content))).map(s=>s.content.slice(0,200)),
            allowedUse:'助手自己的判断；此前版本仅作回顾，不得作为用户的事实。',
          };
        });
        const data = {facts:[],preferences:[],interactions:sources.map(s=>s.memory),sources,review:[]};
        return mergeMemoryQueryResults([result,{status:'ok',data,...data}],Math.min(topK,50));
      }
    }
    return result;
  }

  async recall(query: string, topK = 8): Promise<MemoryRecall> {
    const result = await this.queryMemory(query, topK);
    return { facts: result.facts, preferences: result.preferences,
      ...(result.interactions.length ? { interactions: result.interactions } : {}) };
  }

  private async addWithFingerprint(text: string, metadata: Record<string, unknown>): Promise<boolean> {
    if (!this.memory) return false;
    assertMemorySourcesEligible(this.store,metadata);
    const fingerprint = createMemoryFingerprint(text);
    if (await this.wasApplied(fingerprint) && await this.appliedScopeMatches(fingerprint, metadata,text)) return false;
    const occurrence=deriveRecord('write',text,resolveMemoryKind(parseMemoryCardText(text),metadata.kind),metadata);
    const scope=propositionMetadata({...occurrence.metadata,...occurrence});
    const writeIdentity=exactMemoryHash(JSON.stringify([text,...['subject','world','category','lifecycle','sessionId','eventId','validFrom','validTo','commitmentState','progress'].map(key=>scope[key]??null)]));
    const result = await this.memory.add(text, {
      userId: USER_ID,
      agentId: AGENT_ID,
      infer: false,
      metadata: { ...metadata, fingerprint,writeIdentity,writeOutputSha256:exactMemoryHash(text) },
    });
    const ids = (result?.results || []).map(item => item.id).filter(Boolean);
    let verifiedId: string | undefined;
    for (const id of ids) {
      const actual = await this.memory.get(id);
      if (actual?.id === id && actual.memory === text
        && actual.metadata?.fingerprint === fingerprint && actual.metadata?.writeIdentity===writeIdentity) { verifiedId = id; break; }
    }
    // Some backends persist successfully without returning results; recover from the actual card.
    if (!verifiedId) {
      const persisted = await this.memory.getAll({ topK: 500, showExpired: true,
        filters: { user_id: USER_ID, agent_id: AGENT_ID, fingerprint } });
      verifiedId = persisted.results?.find(item => item.id && item.memory
        && item.memory === text && item.metadata?.fingerprint === fingerprint && item.metadata?.writeIdentity===writeIdentity
        && (item.metadata?.world||"real")===(metadata.world||"real") && (item.metadata?.subject||"user")===(metadata.subject||"user"))?.id;
    }
    if (!verifiedId) throw new Error("记忆写入核验失败：未读回匹配的实际卡片");
    await this.captureRecord(verifiedId);
    this.recordApplied(fingerprint, verifiedId, text,typeof metadata.mutationInputSha256==='string'?metadata.mutationInputSha256:undefined);
    return true;
  }

  private async appliedScopeMatches(fingerprint:string,metadata:Record<string,unknown>,incomingText:string):Promise<boolean> {
    const proof=this.store.getState(`mem0.card.verified.v1.${fingerprint}`);if(!proof)return false;
    const verified=JSON.parse(proof),{id}=verified, actual=await this.memory!.get(id);
    const canonical=readLedger(this.store).records[id];
    const record=canonical||(actual?.memory?deriveRecord(id,actual.memory,resolveMemoryKind(parseMemoryCardText(actual.memory),actual.metadata?.kind),actual.metadata||{}):undefined);
    const prior=propositionMetadata(record?{...record.metadata,...record}:actual?.metadata||{});
    const incoming=actual?.memory?deriveRecord(id,actual.memory,record?.kind||'fact',metadata):undefined;
    let desired=propositionMetadata(incoming?{...incoming.metadata,...incoming}:metadata);
    // Recover an old pre-ledger exact write without inventing old event scope.
    // Existing sourced events must compare independently derived occurrence/time.
    if(!canonical&&!actual?.metadata?.category&&!validSources(actual?.metadata?.sources).length)
      desired={...prior,...metadata,sessionId:prior.sessionId};
    const archiveRaw=this.store.getState(`mem0.card.archive.v2.${fingerprint}`);
    if(archiveRaw&&!metadata.validFrom&&actual?.metadata?.candidateFingerprint===fingerprint
      &&actual.metadata.supersedesId===JSON.parse(archiveRaw).id){
      const sourceKey=(s:ReturnType<typeof validSources>[number])=>JSON.stringify([s.turnId,s.sessionId,s.role,s.quote,s.original,s.sourceVersion,s.at]);
      const incomingSources=validSources(metadata.sources),persisted=new Set(validSources(actual.metadata.sources).map(sourceKey));
      // Only the exact interrupted supersede operation may reuse its generated
      // activation timestamp; a fresh occurrence has different source identity.
      if(incomingSources.length&&incomingSources.every(s=>persisted.has(sourceKey(s))))desired.validFrom=prior.validFrom;
    }
    return Boolean(actual?.memory && (!canonical || canonical.status==='current')
      && sameMemoryProposition({memory:actual.memory,metadata:prior},
        {memory:actual.memory,metadata:desired})
      && (sameMemoryProposition({memory:actual.memory,metadata:prior},{memory:incomingText,metadata:desired})
        ||verified.inputSha256===exactMemoryHash(incomingText)&&verified.contentSha256===exactMemoryHash(actual.memory)));
  }

  private async supplementEvidence(id: string, incoming: Record<string, unknown>): Promise<void> {
    assertMemorySourcesEligible(this.store,incoming);
    const current = await this.memory!.get(id);
    if (!current?.memory) throw new Error('补证目标不存在');
    const canonical = readLedger(this.store).records[id];
    if (canonical && canonical.memory !== current.memory) throw new Error('补证索引正文与权威台账不一致，未升级证据');
    const old = current.metadata || {};
    const support=typeof incoming.verifiedClaimMemory==='string'?deriveRecord('support',incoming.verifiedClaimMemory,
      canonical?.kind||resolveMemoryKind(parseMemoryCardText(current.memory),old.kind),incoming):undefined;
    if(this.sourceCompilation&&incoming.sourceCompilationVerified===true&&typeof incoming.verifiedClaimMemory==='string'
      &&parseMemoryCardText(incoming.verifiedClaimMemory).content.normalize('NFKC').trim()!==parseMemoryCardText(current.memory).content.normalize('NFKC').trim()
      && !sameMemoryProposition({memory:incoming.verifiedClaimMemory,metadata:support?{...support.metadata,...support}:incoming},
        {memory:current.memory,metadata:canonical?{...canonical.metadata,...canonical}:old}))throw new Error('新证据仅支持新命题，不能认证整张旧卡');
    if(!readLedger(this.store).records[id]) this.persistRecord(id,current.memory,{...old,evidenceStatus:'legacy'});
    const metadata = {...old, ...incoming, evidenceStatus:incoming.evidenceStatus || (Array.isArray(incoming.sources) && incoming.sources.length ? "direct" : old.evidenceStatus),
      evidence:incoming.replaceSupportSources===true?incoming.evidence:[...new Set([...(Array.isArray(old.evidence)?old.evidence:[]),...(Array.isArray(incoming.evidence)?incoming.evidence:[])])],
      sources:mergeSources(incoming.replaceSupportSources===true?[]:Array.isArray(old.sources)?old.sources:[],Array.isArray(incoming.sources)?incoming.sources:[]),
    };
    if(canonical){
      const origins={...(canonical.metadata.semanticScopeOrigins as Record<string,unknown>||{})};
      // A flattened vector projection must not promote ledger-derived acquisition
      // dates/session IDs into explicit assertion boundaries on readback.
      for(const [field,origin] of [['validFrom','source-acquisition'],['eventId','source-session']]){
        if(incoming[field]!==undefined)delete origins[field];
        else if(canonical.metadata[field]===undefined||origins[field]===origin)origins[field]=origin;
      }
      Object.assign(metadata,{semanticScopeOrigins:origins});
    }
    assertMemorySourcesEligible(this.store,metadata);
    if (JSON.stringify(metadata) === JSON.stringify(old)) {await this.captureRecord(id);return;}
    await this.memory!.update(id,{metadata});
    const actual=await this.memory!.get(id);
    if (JSON.stringify(actual?.metadata?.sources)!==JSON.stringify(metadata.sources)) throw new Error('新增证据补写回读失败');
    await this.captureRecord(id);
  }

  private recordApplied(fingerprint: string, id: string, text: string,inputSha256=exactMemoryHash(text)): void {
    this.store.setState(`mem0.card.ids.v1.${fingerprint}`, JSON.stringify([id]));
    this.store.setState(`mem0.card.verified.v1.${fingerprint}`, JSON.stringify({ id, fingerprint: createMemoryFingerprint(text),contentSha256:exactMemoryHash(text),inputSha256 }));
    this.markApplied(fingerprint);
  }

  private markApplied(fingerprint: string): void {
    this.store.setState(`mem0.card.applied.v2.${fingerprint}`, fingerprint);
  }

  private async wasApplied(fingerprint: string): Promise<boolean> {
    const verified = this.store.getState(`mem0.card.verified.v1.${fingerprint}`);
    if (verified) {
      const proof = JSON.parse(verified) as { id: string; fingerprint: string;contentSha256?:string;inputSha256?:string };
      const actual = await this.memory!.get(proof.id);
      if (actual?.id === proof.id && actual.memory && createMemoryFingerprint(actual.memory) === proof.fingerprint
        &&(!proof.contentSha256||proof.contentSha256===exactMemoryHash(actual.memory))) {
        this.recordApplied(fingerprint, actual.id, actual.memory,proof.inputSha256);
        return true;
      }
      // A later edit/deletion invalidates this proof; stale metadata must not revive it.
      return false;
    }
    // The legacy claim was written BEFORE Mem0 and is not evidence of a completed write.
    const pendingTarget = this.store.getState(`mem0.card.merge-target.v2.${fingerprint}`);
    if (pendingTarget) {
      const target = await this.memory!.get(pendingTarget);
      const expected = this.store.getState(`mem0.card.merge-expected.v1.${fingerprint}`);
      const exactExpected=this.store.getState(`mem0.card.merge-expected-sha256.v1.${fingerprint}`);
      if (target?.id === pendingTarget && target.memory && Array.isArray(target?.metadata?.appliedFingerprints)
        && target.metadata.appliedFingerprints.includes(fingerprint)
        && (!expected || createMemoryFingerprint(target.memory) === expected)
        &&(!exactExpected||exactMemoryHash(target.memory)===exactExpected)) {
        // Recover only the exact, durably intended write; ordinary evidence
        // supplementation must never import arbitrary projection drift.
        if (expected && createMemoryFingerprint(target.memory) === expected) await this.captureRecord(target.id);
        this.recordApplied(fingerprint, target.id, target.memory,typeof target.metadata?.mutationInputSha256==='string'?target.metadata.mutationInputSha256:undefined);
        return true;
      }
    }
    for (const field of ["fingerprint", "candidateFingerprint"]) {
      const persisted = await this.memory!.getAll({
        topK: 500, showExpired: true,
        filters: { user_id: USER_ID, agent_id: AGENT_ID, [field]: fingerprint },
      });
      const actual = persisted.results?.find(item => item.id && item.memory && item.metadata?.[field] === fingerprint
        && typeof item.metadata?.fingerprint === "string" && createMemoryFingerprint(item.memory) === item.metadata.fingerprint
        &&(!item.metadata.writeOutputSha256||item.metadata.writeOutputSha256===exactMemoryHash(item.memory)));
      if (actual) {
        this.recordApplied(fingerprint, actual.id, actual.memory,typeof actual.metadata?.mutationInputSha256==='string'?actual.metadata.mutationInputSha256:undefined);
        return true;
      }
    }
    return false;
  }

  private async finishSupersede(fingerprint: string): Promise<void> {
    const key = `mem0.card.archive.v2.${fingerprint}`;
    const pending = this.store.getState(key);
    if (!pending) return;
    const before = JSON.parse(pending) as { id: string; memory: string };
    const target = await this.memory!.get(before.id);
    // A manual edit/delete after restart takes precedence over an old archive intent.
    if (target && target.memory === before.memory) {
      if (target.metadata?.status !== "historical") await this.memory!.update(before.id, {
        metadata: { ...target.metadata, status: "historical", validTo: new Date().toISOString() },
      });
      const updated = await this.memory!.get(before.id);
      if (updated?.id !== before.id || updated.memory !== before.memory || updated.metadata?.status !== "historical") throw new Error("记忆归档核验失败");
      // A crash may have committed the index update but not the authority snapshot.
      // Do not clear the durable intent until both layers agree, including on retries.
      await this.captureRecord(before.id);
    }
    this.store.clearState(key, pending);
  }

  private async relatedCurrentCards(card: OrganizedMemoryCard, incoming:Record<string,unknown>, topK = 8): Promise<Array<ReconciliationCard & { memory: string; metadata: Record<string, unknown> }>> {
    if (!this.memory) return [];
    const result = await this.memory.search(serializeMemoryCardText(card), {
      topK,
      filters: { user_id: USER_ID, agent_id: AGENT_ID },
    });
    const ledger=readLedger(this.store);
    // A top-K vector miss is not proof that a new proposition does not exist.
    // Only bounded equivalence can add authoritative fallback targets here.
    const pool=new Map((result.results||[]).filter(item=>item.id).map(item=>[item.id,item]));
    for(const record of Object.values(ledger.records)) {
      const metadata={...record.metadata,...record};
      if(sameMemoryProposition({memory:record.memory,metadata},{memory:serializeMemoryCardText(card),metadata:incoming}))
        pool.set(record.id,{id:record.id,memory:record.memory,metadata});
    }
    return [...pool.values()].flatMap((item) => {
      if (!item.id || !item.memory || this.protection.isHeld(item.id)) return [];
      const parsed = parseMemoryCardText(item.memory);
      const canonical=ledger.records[item.id];
      const metadata = (canonical ? {...canonical.metadata,...canonical} : item.metadata || {}) as Record<string, unknown>;
      const kind = resolveMemoryKind(parsed, metadata.kind);
      const status = metadata.status === "historical" ? "historical" : "current";
      const exactStable=['fact','preference'].includes(kind)&&['fact','preference'].includes(card.kind)
        &&['stable_fact','communication_preference'].includes(String(metadata.category))&&metadata.lifecycle==='durable'
        &&sameMemoryProposition({memory:item.memory,metadata},{memory:serializeMemoryCardText(card),metadata:incoming});
      if (kind !== card.kind&&!exactStable || status === "historical") return [];
      if (!recallEligible(metadata,Date.now(),String(incoming.world||'real'),typeof incoming.sessionId==='string'?incoming.sessionId:undefined)) return [];
      return [{ id: item.id, kind, ...parsed, status, memory: item.memory, metadata }];
    });
  }

  private async reconcileAndWrite(
    card: OrganizedMemoryCard,
    metadata: Record<string, unknown>,
  ): Promise<"added" | "merged" | "superseded" | "existing" | "rejected"> {
    return this.serializeWrite(async()=>{
      const operationId=createHash('sha256').update(JSON.stringify([card,metadata.source,metadata.sessionId,metadata.evidence,metadata.contextTurns,...(metadata.recoveryJobId?[metadata.recoveryJobId]:[])])).digest('hex');
      const key=`mem0.mutation.v2.${operationId}`;
      const priorRaw=this.store.getState(key), prior=priorRaw?JSON.parse(priorRaw):undefined;
      const index=new Set<string>(JSON.parse(this.store.getState('mem0.mutation.index.v2')||'[]'));index.add(operationId);
      this.store.setState('mem0.mutation.index.v2',JSON.stringify([...index]));
      this.store.setState(key,JSON.stringify({card,metadata,attempts:(prior?.attempts||0)+1,status:'pending'}));
      const outcome=await this.reconcileAndWriteLocked(card,metadata);
      this.store.setState(key,JSON.stringify({card,metadata,attempts:(prior?.attempts||0)+1,status:'completed',outcome}));
      return outcome;
    });
  }

  /** Called under the existing writer queue, so rule edits cannot race the checked mutation. */
  private async allowedByStoredRules(
    card: OrganizedMemoryCard,
    metadata: Record<string, unknown>,
    action: ReconciliationDecision["action"] = "add",
  ): Promise<boolean> {
    try{assertMemorySourcesEligible(this.store,metadata);}catch(error){metadata.rejectionCode='asr_source_pending';metadata.rejectionReason=error instanceof Error?error.message:String(error);return false;}
    if (card.kind === "rule") return true; // User-controlled rule maintenance must remain possible.
    let rules: Array<{ id: string; title: string; content: string }> = [];
    let provider: string | undefined;
    const logRejection = (reason: string) => this.store.appendMemoryReconciliationLog({
      runId: randomUUID(), sessionId: typeof metadata.sessionId === "string" ? metadata.sessionId : undefined,
      candidateFingerprint: createMemoryFingerprint(serializeMemoryCardText(card)), candidateKind: card.kind,
      candidateTitle: card.title, candidateContent: card.content, matchedMemories: rules,
      decision: action, reason: `规则拒绝写入：${reason}`, provider, status: "error",
    });
    try {
      const all = await this.readAllMemoryRecords();
      const now = Date.now();
      rules = all.results.flatMap((item) => {
        const parsed = parseMemoryCardText(item.memory);
        if (resolveMemoryKind(parsed, item.metadata?.kind) !== "rule" || item.metadata?.status === "historical") return [];
        // Preserve Mem0's UTC-day expiration semantics after the complete unfiltered scan.
        const expiration = item.metadata?.expiration_date;
        if (expiration) {
          const value = String(expiration), date = new Date(`${value}T00:00:00Z`);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== value)
            throw new Error('记忆规则有效期无法验证');
          if (value < new Date(now).toISOString().slice(0,10)) return [];
        }
        const validFrom = item.metadata?.validFrom;
        const validTo = item.metadata?.validTo;
        for (const date of [validFrom, validTo]) {
          if (date != null && (typeof date !== "string" || !Number.isFinite(Date.parse(date)))) throw new Error("记忆规则有效期无法验证");
        }
        if (typeof validFrom === "string" && Date.parse(validFrom) > now) return [];
        if (typeof validTo === "string" && Date.parse(validTo) <= now) return [];
        return [{ id: item.id, ...parsed }];
      });
      rules=applicableMemoryRules(rules,metadata);
      if (!rules.length) return true;
      const result = await this.completeChatFn({
        usageStage:'memory.rule-check', requested: memoryProvider(this.env), system: promptText("memory.write-rules"), webSearch: false, env: this.env,
        user: JSON.stringify({ currentRules: rules, candidate: card, semanticScope:{subject:metadata.subject,world:metadata.world,category:metadata.category}, evidence: metadata.evidence || [], contextTurns: metadata.contextTurns || [], contextEvidence:metadata.contextEvidence || [], adoptedGuidanceSources:adoptedCommunicationAnchors((metadata.contextTurns || []) as DreamTurn[]), action }),
      });
      provider = result.provider;
      const permission = parseMemoryWritePermission(result.text);
      if (permission.allow) return true;
      metadata.rejectionCode = "rule_prohibition";
      metadata.rejectionReason = permission.reason;
      logRejection(permission.reason);
      return false;
    } catch (error) {
      const reason = `规则检查未完成，未放行：${error instanceof Error ? error.message : String(error)}`;
      logRejection(reason);
      throw new Error(reason);
    }
  }

  private async reconcileAndWriteLocked(
    card: OrganizedMemoryCard,
    metadata: Record<string, unknown>,
  ): Promise<"added" | "merged" | "superseded" | "existing" | "rejected"> {
    if (!this.memory) throw new Error("Mem0 尚未配置");
    if(Array.isArray(metadata.contextTurns))metadata.contextTurns=hydrateMemoryTurns(this.store,metadata.contextTurns as DreamTurn[]);
    try{assertMemorySourcesEligible(this.store,metadata);}catch(error){metadata.rejectionCode='asr_source_pending';metadata.rejectionReason=error instanceof Error?error.message:String(error);return 'rejected';}
    const userQuotes = Array.isArray(metadata.evidence) ? metadata.evidence.join('\n') : '';
    if (!metadata.world) metadata.world = /(?:故事里|小说里|角色扮演|虚构)/u.test(userQuotes) ? 'fictional'
      : /(?:假如|假设|如果我|要是我)/u.test(userQuotes) ? 'hypothetical'
      : /(?:朋友说|转述|引用)/u.test(userQuotes) ? 'quoted' : 'real';
    if (!metadata.subject) metadata.subject = metadata.world === 'quoted' ? 'other' : /(?:你的|你是|你出生|你喜欢|你不喜欢)/u.test(userQuotes) && !/(?:我的|我是|我出生|我喜欢|我不喜欢)/u.test(userQuotes)?'assistant':'user';
    if (!validateMemoryWrite(card, metadata)) {
      const issue=memoryWriteProblem(card,metadata)!;
      metadata.rejectionCode = issue.code;
      metadata.rejectionReason = issue.reason;
      return "rejected";
    }
    if (Array.isArray(metadata.contextTurns)) {
      const evidence=Array.isArray(metadata.evidence)?metadata.evidence as string[]:[],turns=metadata.contextTurns as DreamTurn[];
      metadata.sources = mergeSources(sourcesFor(evidence,turns,typeof metadata.sessionId==='string'?metadata.sessionId:undefined),
        adoptedUserContentSources(card.content,evidence,turns));
      if ((metadata.sources as unknown[]).length) metadata.evidenceStatus = "direct";
    }

    const serialized = serializeMemoryCardText(card);
    metadata.mutationInputSha256=exactMemoryHash(serialized);
    const fingerprint = createMemoryFingerprint(serialized);
    if (this.store.getState(`mem0.card.deleted.v1.${fingerprint}`)) {
      metadata.rejectionCode = "deleted_memory";
      metadata.rejectionReason = "用户已删除这条记忆，不自动重新写入";
      return "rejected";
    }
    if (!await this.allowedByStoredRules(card, metadata)) return "rejected";
    if (Array.isArray(metadata.contextTurns)) {
      if (card.kind !== 'rule' && !metadata.semanticReviewed) {
        const review = await this.completeChatFn({usageStage:'memory.grounding',requested:memoryProvider(this.env),system:promptText("memory.grounding"),
          user:JSON.stringify({candidate:{...card,memory:card.content},evidence:metadata.evidence,contextTurns:metadata.contextTurns,currentUserText:metadata.currentUserText,source:metadata.source}),webSearch:false,env:this.env});
        const permission = parseMemoryWritePermission(review.text);
        if (!permission.allow) {metadata.rejectionCode='semantic_scope';metadata.rejectionReason=permission.reason;return 'rejected';}
        const reviewed=JSON.parse(review.text);
        Object.assign(metadata,parseMemorySemantics(reviewed));
        if (metadata.category === 'communication_preference') card = {...card,kind:'preference'};
        if (metadata.category === 'plan') card = {...card,kind:'interaction'};
        if(Array.isArray(reviewed.evidence)) {
          const extra=sourcesFor(reviewed.evidence.filter((q:unknown):q is string=>typeof q==='string'),metadata.contextTurns as DreamTurn[],typeof metadata.sessionId==='string'?metadata.sessionId:undefined);
          metadata.sources=mergeSources(metadata.sources as any[],extra);
          metadata.evidence=[...new Set([...(metadata.evidence as string[]),...extra.map(source=>source.quote)])];
        }
        metadata.semanticReview={reason:permission.reason};
        metadata.semanticReviewed = true;
        if(!validateMemoryWrite(card,metadata)) {metadata.rejectionReason='语义属性与用户原话范围不符';return 'rejected';}
      }
    }
    if (await this.wasApplied(fingerprint) && await this.appliedScopeMatches(fingerprint, metadata,serialized)) {
      await this.finishSupersede(fingerprint);
      const proof = this.store.getState(`mem0.card.verified.v1.${fingerprint}`);
      if (proof) { const {id}=JSON.parse(proof); await this.supplementEvidence(id, metadata); metadata.resultMemoryId=id; }
      return "existing";
    }
    const runId = randomUUID();
    const incomingRecord=deriveRecord('incoming',serialized,card.kind,metadata);
    const incomingComparable={...incomingRecord.metadata,...incomingRecord};
    const matches = (await this.relatedCurrentCards(card,incomingComparable)).filter(match => (match.metadata.world || "real") === metadata.world && (match.metadata.subject || "user") === metadata.subject);
    const exact = matches.find((match) => sameMemoryProposition({memory:match.memory,metadata:match.metadata},{memory:serialized,metadata:incomingComparable}));
    let provider: string | undefined;
    let decision: ReconciliationDecision | undefined = exact
      ? { action: "skip_duplicate" as const, targetId: exact.id, title: card.title, content: card.content, reason: "与已有记忆内容相同。" }
      : matches.length
        ? undefined
        : { action: "add" as const, title: card.title, content: card.content, reason: "没有找到同类相关记忆，直接新增。" };
    let logStatus: "applied" | "fallback" | "error" = "applied";
    if (!decision) {
      try {
        const result = await this.completeChatFn({
          requested: memoryProvider(this.env),
          usageStage:'memory.reconcile', system: promptText("memory.reconciliation"),
          user: buildReconciliationInput({ ...card, metadata }, matches),
          webSearch: false,
          env: this.env,
        });
        provider = result.provider;
        decision = parseReconciliationDecision(result.text, card, matches);
      } catch (error) {
        // Provider failure is not evidence that two propositions are distinct.
        // Leave the durable mutation pending for bounded recovery; repeated failed
        // attempts must not grow a collection of possibly duplicate current cards.
        throw new Error(`记忆去重核对未完成，原话与待办保留，暂不新增可能重复的卡：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (!decision) throw new Error('记忆整理未返回决策');
    const decisionTargetId = decision.targetId;
    let target = matches.find((match) => match.id === decisionTargetId);
    let finalMetadata = metadata;
    if ((decision.action === 'merge' || decision.action === 'supersede' || (decision.action === 'skip_duplicate' && !exact)) && target?.id) {
      const finalCard = decision.action === 'skip_duplicate'
        ? {...parseMemoryCardText(target.memory),kind:card.kind}
        : { kind: card.kind, title: decision.title, content: decision.content };
      const oldRecord = readLedger(this.store).records[target.id];
      const oldSources = (oldRecord?.sources || []).filter(source => source.role === 'user'
        && typeof source.original === 'string' && source.original.includes(source.quote));
      const trustedOld = Boolean(oldRecord && ['direct', 'confirmed'].includes(oldRecord.evidenceStatus)
        && oldSources.length && oldRecord.memory === target.memory);
      const newTurns = Array.isArray(metadata.contextTurns) ? metadata.contextTurns as DreamTurn[] : [];
      const combinedTurns: DreamTurn[] = [...new Map([
        ...oldSources.map(source => ({ id: source.turnId, sessionId: source.sessionId, role: source.role,
          content: source.original, createdAt: source.at, sourceVersion: source.sourceVersion })),
        ...newTurns,
      ].map(turn => [JSON.stringify([turn.sessionId, turn.id, turn.role, turn.content]), turn])).values()] as DreamTurn[];
      const evidence = [...new Set([...oldSources.map(source => source.quote),
        ...(Array.isArray(metadata.evidence) ? metadata.evidence as string[] : [])])];
      const checkedMetadata: Record<string, unknown> = { ...metadata, contextTurns: combinedTurns, evidence,
        requiredEvidence:metadata.evidence,
        sources: sourcesFor(evidence, combinedTurns, typeof metadata.sessionId === 'string' ? metadata.sessionId : undefined) };
      try {
        const result = await this.completeChatFn({ usageStage:'memory.merge-verify',requested: memoryProvider(this.env),
          system: promptText("memory.grounding") + promptText("memory.memory.07"),
          user: JSON.stringify({ candidate: { ...finalCard, memory: finalCard.content }, incomingCandidate:card, evidence,
            contextTurns: combinedTurns, currentUserText: metadata.currentUserText, source: metadata.source,
            action: decision.action, priorMemory: { memory: target.memory, evidenceStatus: oldRecord?.evidenceStatus || 'legacy', verified: trustedOld } }),
          webSearch: false, env: this.env });
        const permission = parseMemoryWritePermission(result.text);
        if (!permission.allow) throw new Error(permission.reason);
        if(this.sourceCompilation){
          const targetForReview={...(oldRecord!),memory:serializeMemoryCardText(finalCard),id:target.id,kind:card.kind};
          const compiled=await this.compileSourceClaims(combinedTurns,[targetForReview]);
          const disposition=compiled.dispositions[0];
          if(disposition.verdict!=='supported'||disposition.claimIndexes.length!==1||compiled.questions.length)throw new Error('合并正文未获得完整单项来源支持，保留原件和分离的新命题');
          // The complete final card has now been independently verified against
          // old and new originals. Keep that proof and source set together.
          checkedMetadata.verifiedClaimMemory=serializeMemoryCardText(finalCard);
        }
        const fidelity=sourceFidelityProblem(finalCard,checkedMetadata);
        if(fidelity)throw new Error(fidelity);
        // A broad allow cannot confer evidence on legacy clauses absent from the supplied originals.
        if (!trustedOld) throw new Error('旧记忆缺少已核验原话，保留原件并单独保存新候选');
        Object.assign(checkedMetadata, parseMemorySemantics(JSON.parse(result.text)));
        checkedMetadata.semanticReviewed = true;
        checkedMetadata.semanticReview = { reason: permission.reason, stage: 'reconciled-final' };
        if (!validateMemoryWrite(finalCard, checkedMetadata)) throw new Error('最终正文未通过原话及语义范围校验');
        if (!await this.allowedByStoredRules(finalCard, checkedMetadata, decision.action)) throw new Error(String(checkedMetadata.rejectionReason || '最终正文违反记忆规则'));
        finalMetadata = checkedMetadata;
      } catch (error) {
        logStatus = 'fallback';
        decision = { action: 'keep_both', title: card.title, content: card.content,
          reason: `最终正文审核未放行，已保留原卡与有效新候选：${error instanceof Error ? error.message : String(error)}` };
        target = undefined;
      }
    }
    const logBase = {
      runId, sessionId: typeof metadata.sessionId === "string" ? metadata.sessionId : undefined,
      candidateFingerprint: fingerprint, candidateKind: card.kind,
      candidateTitle: card.title, candidateContent: card.content,
      matchedMemories: matches.map(({ id, kind, title, content, status }) => ({ id, kind, title, content, status })),
      decision: decision.action, targetMemoryId: decision.targetId, reason: decision.reason, provider,
    };

    if (decision.action === "skip_duplicate") {
      const actual = target?.id ? await this.memory.get(target.id) : undefined;
      if (!actual?.id || !actual.memory || actual.memory !== target!.memory) {
        throw new Error("已有记忆核验失败：目标卡片已删除或发生变化");
      }
      await this.supplementEvidence(actual.id, finalMetadata);
      metadata.resultMemoryId = actual.id;
      this.recordApplied(fingerprint, actual.id, actual.memory,exactMemoryHash(serialized));
      this.store.appendMemoryReconciliationLog({ ...logBase, before: target, after: target, status: logStatus });
      return "existing";
    }

    if (decision.action === "merge" && target?.id) {
      if(!readLedger(this.store).records[target.id]) this.persistRecord(target.id,target.memory,{...target.metadata,evidenceStatus:"legacy"});
      const merged = { title: decision.title, content: decision.content, kind: card.kind };
      this.store.setState(`mem0.card.merge-target.v2.${fingerprint}`, target.id);
      this.store.setState(`mem0.card.merge-expected.v1.${fingerprint}`, createMemoryFingerprint(serializeMemoryCardText(merged)));
      this.store.setState(`mem0.card.merge-expected-sha256.v1.${fingerprint}`,exactMemoryHash(serializeMemoryCardText(merged)));
      try {
        await this.memory.update(target.id, {
          text: serializeMemoryCardText(merged),
          metadata: { ...target.metadata, ...finalMetadata,writeOutputSha256:exactMemoryHash(serializeMemoryCardText(merged)), appliedFingerprints: [
            ...(Array.isArray(target.metadata.appliedFingerprints) ? target.metadata.appliedFingerprints : []),
            fingerprint,
          ] },
        });
        const actual = await this.memory.get(target.id);
        if (actual?.id !== target.id || !actual.memory
          || actual.memory !== serializeMemoryCardText(merged)
          || !Array.isArray(actual.metadata?.appliedFingerprints) || !actual.metadata.appliedFingerprints.includes(fingerprint)) {
          throw new Error("记忆合并核验失败：未读回匹配的更新内容和写入身份");
        }
        await this.captureRecord(target.id);
        metadata.resultMemoryId = target.id;
        this.recordApplied(fingerprint, target.id, actual.memory,exactMemoryHash(serialized));
        this.store.appendMemoryReconciliationLog({ ...logBase, before: target, after: merged, resultMemoryId: target.id, status: logStatus });
        return "merged";
      } catch (error) {
        this.store.appendMemoryReconciliationLog({ ...logBase, reason: `${decision.reason}；合并未能确认完成，重试时核对实际卡片：${error instanceof Error ? error.message : String(error)}`, before: target, status: "error" });
        throw error;
      }
    }

    const nextCard = decision.action === "supersede"
      ? { title: decision.title, content: decision.content, kind: card.kind }
      : card;
    if (decision.action === "supersede" && target?.id) {
      this.store.setState(`mem0.card.archive.v2.${fingerprint}`, JSON.stringify({ id: target.id, memory: target.memory }));
    }
    const added = await this.addWithFingerprint(serializeMemoryCardText(nextCard), {
      ...finalMetadata,
      candidateFingerprint: fingerprint,
      kind: card.kind,
      status: "current",
      ...(decision.action === "supersede" && target?.id ? { supersedesId: target.id, validFrom: new Date().toISOString() } : {}),
    });
    const addedIds = this.store.getState(`mem0.card.ids.v1.${createMemoryFingerprint(serializeMemoryCardText(nextCard))}`);
    if (addedIds) metadata.resultMemoryId = JSON.parse(addedIds)[0];
    if (typeof metadata.resultMemoryId !== "string") throw new Error("记忆写入核验失败：缺少实际卡片 ID");
    this.recordApplied(fingerprint, metadata.resultMemoryId, serializeMemoryCardText(nextCard),exactMemoryHash(serialized));
    if (!added) {
      await this.finishSupersede(fingerprint);
      this.store.appendMemoryReconciliationLog({ ...logBase, decision: "skip_duplicate", reason: "相同候选已在此前写入，未重复添加。", before: target, status: "applied" });
      return "existing";
    }
    if (decision.action === "supersede" && target?.id) {
      try {
        await this.finishSupersede(fingerprint);
      } catch (error) {
        this.store.appendMemoryReconciliationLog({
          ...logBase, decision: "keep_both", reason: `${decision.reason}；旧状态归档失败，因此安全保留两条当前记忆：${error instanceof Error ? error.message : String(error)}`,
          before: target, after: nextCard, status: "fallback",
        });
        throw error;
      }
      this.store.appendMemoryReconciliationLog({ ...logBase, before: target, after: nextCard, status: logStatus });
      return "superseded";
    }
    this.store.appendMemoryReconciliationLog({ ...logBase, before: target, after: nextCard, status: logStatus });
    return "added";
  }

  async importNaturalLanguage(text: string): Promise<{ imported: number; cards: OrganizedMemoryCard[] }> {
    if (!this.memory) throw new Error("Mem0 尚未配置");
    const input = text.trim();
    if (input.length < 4 || input.length > 10_000) {
      throw new Error("导入内容需要在 4 到 10000 个字符之间");
    }
    const result = await this.completeChatFn({
      requested: memoryProvider(this.env),
      usageStage:'memory.import', system: promptText("memory.import"),
      user: input,
      webSearch: false,
      env: this.env,
    });
    const cards = parseImportedMemoryCards(result.text);
    if (!cards.length) throw new Error("没有整理出可导入的中文长期记忆");

    const importedCards: OrganizedMemoryCard[] = [];
    for (const card of cards) {
      const outcome = await this.reconcileAndWrite(card, {
        ...card.semantics,
        source: "imported",
        evidence: [input],
        contextTurns: [{role:"user",content:input}],
        trusted: true,
        language: "zh-CN",
      });
      if (outcome !== "existing" && outcome !== "rejected") importedCards.push(card);
    }
    return { imported: importedCards.length, cards: importedCards };
  }

  async rememberExplicitInstruction(userText: string, sessionId: string, contextTurns: DreamTurn[] = [{ role: "user", content: userText }], onlyRules = false, confirmedRequest = false): Promise<ExplicitMemoryResult> {
    return withUsageContext({trigger:'explicit',stage:'memory.explicit',sessionId,jobId:randomUUID()},()=>this.rememberExplicitInstructionScoped(userText,sessionId,contextTurns,onlyRules,confirmedRequest));
  }
  private async rememberExplicitInstructionScoped(userText:string,sessionId:string,contextTurns:DreamTurn[],onlyRules:boolean,confirmedRequest:boolean):Promise<ExplicitMemoryResult> {
    if (!isExplicitMemoryRequest(userText) && !confirmedRequest) return { status: "no_eligible_content", count: 0, receipt: memoryWriteReceipt() };
    if (!this.memory) return { status: "unavailable", count: 0, receipt: memoryWriteReceipt({ failed: 1, reasons: ["Mem0 尚未配置"] }) };
    contextTurns=hydrateMemoryTurns(this.store,contextTurns.map(t=>({...t,sessionId:t.sessionId||sessionId})));
    try{assertMemorySourcesEligible(this.store,{sessionId,contextTurns,evidence:[userText]});}
    catch(error){return {status:'no_eligible_content',count:0,receipt:memoryWriteReceipt({rejected:1,issues:[{code:'asr_source_pending',reason:error instanceof Error?error.message:String(error)}]})};}
    contextTurns=factualMemoryTurns(contextTurns);
    const result = await this.completeChatFn({
      requested: memoryProvider(this.env),
      usageStage:'memory.import', system: promptText("memory.import"),
      user: [
        promptText("memory.memory.08"),
        promptText("memory.memory.09"),
        ...(onlyRules ? [promptText("memory.memory.10")] : []),
        buildDreamTranscript(contextTurns),
        userText.trim(),
      ].join("\n"),
      webSearch: false,
      env: this.env,
    });
    const arrayText = result.text.match(/\[[\s\S]*\]/)?.[0];
    if (!arrayText) throw new Error("记忆整理结果不是 JSON 数组，稍后重试");
    const parsed: unknown = JSON.parse(arrayText);
    if (!Array.isArray(parsed)) throw new Error("记忆整理结果不是 JSON 数组，稍后重试");
    const cards = parseImportedMemoryCards(result.text);
    if (parsed.length && !cards.length) throw new Error("记忆整理结果没有有效卡片，稍后重试");
    let remembered = 0;
    const receipt = memoryWriteReceipt();
    for (const card of cards) {
      if (onlyRules && card.kind !== "rule") { receipt.rejected += 1; receipt.reasons.push("本次为记忆规则维护，拒绝无关事实候选"); continue; }
      const metadata = {
        ...card.semantics,
        source: "explicit-conversation",
        sessionId,
        contextTurns,
        evidence: [userText.trim()],
        trusted: true,
        language: "zh-CN",
        rejectionReason: "",
      };
      let outcome: string;
      try { outcome = await this.reconcileAndWrite(card, metadata); } catch (error) {
        receipt.failed += 1;
        receipt.reasons.push(error instanceof Error ? error.message : String(error));
        const failure = error instanceof Error ? error : new Error(String(error));
        Object.assign(failure, { memoryReceipt: memoryWriteReceipt(receipt) });
        throw failure;
      }
      this.addOutcome(receipt, outcome, card, metadata.rejectionReason, metadata);
      if (outcome !== "existing" && outcome !== "rejected") remembered += 1;
    }
    const finalized = memoryWriteReceipt(receipt);
    return remembered ? { status: "written", count: remembered, receipt: finalized } : { status: "no_eligible_content", count: 0, receipt: finalized };
  }

  /** Update standing context immediately; long-term card extraction stays off the reply path. */
  observeTurn(user: string, assistant: string): void {
    startBackgroundMemoryWrite(
      () => this.rememberTurn(user, assistant),
      this.reportError,
    );
  }

  private addOutcome(receipt: MemoryWriteReceipt, outcome: string, card: OrganizedMemoryCard, reason?: string, metadata?: Record<string, unknown>): void {
    if (outcome === "existing") receipt.existing += 1;
    else if (outcome === "rejected") {
      receipt.rejected += 1; receipt.reasons.push(reason || "候选未通过当前记忆规则或证据校验");
      const code=String(metadata?.rejectionCode || 'semantic_scope');
      const safe=String(reason || '候选与用户原话的范围不一致').replace(/[\r\n]/g,' ').slice(0,240);
      (receipt.issues ||= []).push({code,reason:safe,candidateId:createMemoryFingerprint(serializeMemoryCardText(card)),candidateContent:card.content});
    }
    else receipt.written += 1;
    if(outcome!=="rejected")(receipt.savedContents ||= []).push(card.content);
    const fingerprint = createMemoryFingerprint(serializeMemoryCardText(card));
    const stored = this.store.getState(`mem0.card.ids.v1.${fingerprint}`);
    if (stored) receipt.cardIds.push(...JSON.parse(stored));
    if (typeof metadata?.resultMemoryId === "string" && !receipt.cardIds.includes(metadata.resultMemoryId)) receipt.cardIds.push(metadata.resultMemoryId);
  }


  /** Generated claims use independent verification; exact paired adoptions use
   * deterministic source binding and the ordinary protected write gates. */
  private async compileSourceClaims(turns:DreamTurn[],records:MemoryRecord[]=[],focus?:string,proposal?:unknown, purpose?:'target-maintenance'):Promise<SourceCompilation>{
    const hydrated=hydrateMemoryTurns(this.store,turns);
    // Resolve before filtering pending turns: removing one must not pair the
    // current command with an older, unrelated preference.
    const literalCandidate=!records.length&&focus!==undefined&&proposal===undefined&&purpose!=='target-maintenance'
      ? buildContextualColorPreference(hydrated,focus) || buildLiteralPreference(hydrated,focus) : undefined;
    turns=factualMemoryTurns(hydrated);
    if(!turns.some(t=>t.role==='user'))return {claims:[],dispositions:records.map(r=>({id:r.id,verdict:'uncertain',claimIndexes:[],reason:'语音原话待核对，不能借重复或复述升级为事实',question:'请完整说明需要确认的事实及准确名称？'})),questions:[{reason:'语音来源待核对，原件与历史保留',question:'请用准确名称完整说明需要记住的那句话？'}]};
    if(!turns.length||turns.length>400||JSON.stringify(turns).length>160000)throw new Error('来源范围为空或过大，请按完整会话分批，禁止截断原话');
    const targets=records.map(r=>({id:r.id,memory:r.memory,kind:r.kind,subject:r.subject,world:r.world,category:r.category,status:r.status,evidenceStatus:r.evidenceStatus,
      source:r.metadata.source,version:r.version,sources:r.sources.map(s=>({turnId:s.turnId,sessionId:s.sessionId,quote:s.quote}))}));
    const nonSexualRoleOnly=Boolean(this.getMinorRoleRecord());
    const ownerGuidance=new OwnerPromptStore(this.store).read();
    const parse=(raw:string)=>{const compiled=parseSourceCompilation(raw,turns,records.map(r=>r.id),focus,records,nonSexualRoleOnly,!records.length);return purpose==='target-maintenance'?constrainMaintenanceCompilation(compiled,records):compiled;};
    if(literalCandidate){
      // This literal assertion or exact field substitution is already decided by
      // raw user turns; keep ordinary source/focus/semantic/fidelity gates.
      return parse(JSON.stringify({claims:[literalCandidate],dispositions:[],questions:[]}));
    }
    const selected=currentAdoptedGuidance(turns,focus);
    if(!records.length&&selected.length&&purpose!=='target-maintenance'){
      // This is a verbatim, paired user adoption, not a generated paraphrase.
      // Keep the exact response (including pronouns) through the same admission,
      // source, stored-rule, reconciliation and protected-write gates as any card.
      return parse(JSON.stringify({claims:selected.map(anchor=>({memory:anchor.quote,kind:'preference',
        evidence:[anchor.adoption,focus!],contextEvidence:[{turnId:anchor.turnId,role:anchor.role,quote:anchor.quote}],
        semantics:{subject:'user',world:'real',category:'communication_preference',priority:'P1',lifecycle:'durable'}})),dispositions:[],questions:[]}));
    }
    const repairAnchors=currentAdoptedGuidance(turns,turns.at(-1)?.role==='user'?turns.at(-1)!.content:undefined);
    if(records.length&&proposal&&purpose!=='target-maintenance'&&repairAnchors.length
      &&Array.isArray((proposal as SourceCompilation).claims)
      &&(proposal as SourceCompilation).claims.every(claim=>claim&&repairAnchors.some(anchor=>claim.memory===anchor.quote))
      &&records.every(record=>record.kind==='preference'&&record.subject==='user'&&record.world==='real'&&record.category==='communication_preference'
        &&record.sources.some(source=>turns.some(turn=>turn.id===source.turnId&&turn.sessionId===source.sessionId)))){
      // The caller selected these exact targets and supplied the confirmed
      // wording. A second paraphrase adds no evidence and can reverse pronouns.
      // This shortcut never invents a claim, disposition, or user confirmation.
      const exact=parse(JSON.stringify(proposal));
      if(!exact.questions.length&&exact.claims.length===repairAnchors.length
        &&exact.claims.every(claim=>repairAnchors.some(anchor=>claim.memory===anchor.quote
          &&claim.contextEvidence?.some(ref=>ref.turnId===anchor.turnId&&ref.quote===anchor.quote)
          &&claim.evidence.includes(anchor.adoption)))
        &&exact.dispositions.every(d=>d.verdict==='replace'&&!d.question))return exact;
    }
    const input={purpose:purpose||'explicit-source-repair',allowNewClaims:purpose!=='target-maintenance',contextTurns:turns,adoptedGuidanceSources:purpose==='target-maintenance'?[]:adoptedCommunicationAnchors(turns),currentAdoptedGuidance:currentAdoptedGuidance(turns,focus),targets,currentUserText:focus,nonSexualRoleOnly,asOf:new Date().toISOString(),conversationIdentity:{assistantId:AGENT_ID,assistantName:'语音陪伴助手',userAddress:'用户',scope:'speaker_reference_only'},ownerGuidance:{text:ownerGuidance.text,revision:ownerGuidance.revision}};
    // Extract independently before showing old cards: a wrong old subject/world
    // must not become the anchor for both model passes.
    const draft=proposal===undefined?await this.completeChatFn({requested:memoryProvider(this.env),usageStage:'memory.source-extract',system:promptText("memory.source-compilation", { "AGE_SCOPE_RULE": promptText("memory.age-scope") }),user:JSON.stringify({...input,targets:[]}),webSearch:false,env:this.env}):{text:JSON.stringify(proposal)};
    let parsed:unknown=draft.text,validationError:string|undefined;
    try{parsed=proposal===undefined?parseSourceCompilation(draft.text,turns,[],focus,[],nonSexualRoleOnly,true):parse(draft.text);}catch(error){validationError=error instanceof Error?error.message:String(error);}
    const verified=await this.completeChatFn({requested:memoryProvider(this.env),usageStage:'memory.source-verify',system:promptText("memory.source-verification", { "SOURCE_COMPILATION_SYSTEM": promptText("memory.source-compilation", { "AGE_SCOPE_RULE": promptText("memory.age-scope") }) }),user:JSON.stringify({...input,proposal:parsed,validationError}),webSearch:false,env:this.env});
    try{return parse(verified.text);}catch(error){
      const final=await this.completeChatFn({requested:memoryProvider(this.env),usageStage:'memory.source-repair',system:promptText("memory.source-verification", { "SOURCE_COMPILATION_SYSTEM": promptText("memory.source-compilation", { "AGE_SCOPE_RULE": promptText("memory.age-scope") }) })+promptText("memory.memory.11"),user:JSON.stringify({...input,proposal:verified.text,validationError:error instanceof Error?error.message:String(error)}),webSearch:false,env:this.env});
      // Only a completed independent verification and one repair may fall back
      // to per-claim extraction. Maintenance remains atomic and fail-closed.
      return records.length || purpose==='target-maintenance' ? parse(final.text)
        : parseSourceCompilation(final.text,turns,[],focus,[],nonSexualRoleOnly,true,true);
    }
  }

  async planSourceRepair(input:{ids:string[];sessionIds:string[];purpose?:'target-maintenance';proposal?:unknown;turnIds?:number[];sourceIds?:string[];confirmations?:Array<{sourceId:string;question:string;answer:string}>}){
    if(!this.memory)throw new Error('Mem0 尚未配置');
    if(!Array.isArray(input.ids)||input.ids.length>12||!Array.isArray(input.sessionIds)||input.sessionIds.length>8)throw new Error('每批最多12个目标和8个完整会话');
    const ledger=readLedger(this.store);const records=[...new Set(input.ids)].filter(id=>!this.protection.isHeld(id)).map(id=>ledger.records[id]);
    if(input.ids.length&&!records.length)throw new Error("受保护记忆不参与自动来源修复");
    if(records.some(r=>!r||r.status==='retracted'||r.status==='superseded'))throw new Error('目标不存在、已删除或已归档，禁止复活');
    const turns:DreamTurn[]=[...new Set(input.sessionIds)].flatMap(id=>this.store.listSessionTurns(id)).filter(t=>!input.turnIds||input.turnIds.includes(t.id as number));
    if(input.turnIds&&input.turnIds.some(id=>!turns.some(t=>t.id===id)))throw new Error('所选完整原话不在指定会话中');
    const archive:Record<string,any>=JSON.parse(this.store.getState('mem0.source-archive.v1')||'{}');
    if((input.sourceIds?.length||0)>200)throw new Error('每批最多200条补充原话');
    for(const sourceId of input.sourceIds||[]){if(!archive[sourceId])throw new Error('补充原话不存在');turns.push(archive[sourceId].turn);}

    for(const r of records){
      const contexts=!input.turnIds&&Array.isArray(r.metadata.contextTurns)?r.metadata.contextTurns as DreamTurn[]:[];
      for(const t of contexts){
        if(t.id===undefined||!t.sessionId)continue;
        const live=this.store.listSessionTurns(t.sessionId).find(x=>x.id===t.id&&x.role===t.role&&x.content===t.content);
        const archived=archive[String(t.id)]?.turn;
        const actual=live||(archived?.id===t.id&&archived.sessionId===t.sessionId&&archived.role===t.role&&archived.content===t.content?archived:undefined);
        if(actual&&!turns.some(x=>x.id===actual.id&&x.sessionId===actual.sessionId))turns.push(actual);
      }
      for(const source of r.sources){
        if(turns.some(t=>t.id===source.turnId&&t.sessionId===source.sessionId&&t.content===source.original))continue;
        const actual=source.sessionId?this.store.listSessionTurns(source.sessionId).find(t=>t.id===source.turnId&&t.role==='user'&&t.content===source.original):undefined;
        if(actual)turns.push(actual);
        else if(archive[source.turnId]?.turn?.content===source.original)turns.push(archive[source.turnId].turn);
        else if(['manual-edit','imported'].includes(String(r.metadata.source)))turns.push({id:source.turnId,sessionId:source.sessionId,role:'user',content:source.original,sourceVersion:source.sourceVersion});
      }
    }
    turns.splice(0,turns.length,...hydrateMemoryTurns(this.store,turns));
    turns.sort((a,b)=>Date.parse(a.createdAt||'9999-01-01')-Date.parse(b.createdAt||'9999-01-01'));
    const confirmations=input.confirmations||[];
    if(confirmations.length>4||confirmations.some(c=>!c.sourceId||c.sourceId.length>200||!c.question||c.question.length>4000||!c.answer||c.answer.length>2000))throw new Error('用户确认来源无效');
    const confirmedArchive={...archive};let archiveChanged=false;
    for(const c of confirmations){
      // External human confirmations are labelled with their real provenance, never forged as voice turns.
      const originals:DreamTurn[]=[{id:c.sourceId+':question',sessionId:'external-user-confirmation',role:'assistant',content:c.question,sourceVersion:1},
        {id:c.sourceId,sessionId:'external-user-confirmation',role:'user',content:c.answer,sourceVersion:1}];
      for(const original of originals){
        const key=String(original.id),existing=Object.hasOwn(confirmedArchive,key)?confirmedArchive[key]:undefined;
        if(existing&&(existing.origin!=='external-user-confirmation'||existing.turn?.id!==original.id||existing.turn?.sessionId!==original.sessionId||existing.turn?.role!==original.role||existing.turn?.content!==original.content))throw new Error('用户确认来源ID冲突，原始确认未覆盖');
        if(!existing){Object.defineProperty(confirmedArchive,key,{value:{origin:'external-user-confirmation',turn:original},enumerable:true,configurable:true,writable:true});archiveChanged=true;}
        const prior=turns.find(t=>t.id===original.id&&t.sessionId===original.sessionId);
        if(prior&&(prior.role!==original.role||prior.content!==original.content))throw new Error('用户确认来源ID冲突，原始确认未覆盖');
        if(!prior)turns.push(original);
      }
    }
    // The existing source archive is exported with complete backups and survives
    // consolidation-derived IDs; a display card's context alone is not durable provenance.
    if(archiveChanged)this.store.setState('mem0.source-archive.v1',JSON.stringify(confirmedArchive));
    const bases=records.map(r=>({id:r.id,memory:r.memory,kind:r.kind,version:r.version,hash:createMemoryFingerprint(r.memory)}));
    const ownerPromptRevision=new OwnerPromptStore(this.store).read().revision;
    const policyHash=createHash('sha256').update(promptText("memory.source-compilation", { "AGE_SCOPE_RULE": promptText("memory.age-scope") })+promptText("memory.source-verification", { "SOURCE_COMPILATION_SYSTEM": promptText("memory.source-compilation", { "AGE_SCOPE_RULE": promptText("memory.age-scope") }) })+JSON.stringify(currentMemoryPolicyTexts())+'policy3:literal-adoption-v1:'+Boolean(this.getMinorRoleRecord())+':'+ownerPromptRevision).digest('hex');
    const sourceRunKey='mem0.source-run.v1.'+createHash('sha256').update(JSON.stringify({purpose:input.purpose,policyHash,turns,ids:records.map(r=>r.id).sort()})).digest('hex');
    const completedRaw=this.store.getState(sourceRunKey);
    if(completedRaw){const done=JSON.parse(completedRaw);if(records.every(r=>done.versions[r.id]===r.version)){const saved=this.store.getState('mem0.source-plan.v1.'+done.planId);if(saved)return JSON.parse(saved);}}

    const signature=createHash('sha256').update(JSON.stringify({policy:3,purpose:input.purpose,policyHash,turns,bases})).digest('hex');
    const key='mem0.source-plan.v1.'+signature;
    const prior=this.store.getState(key);if(prior)return JSON.parse(prior);
    const compilation:SourceCompilation=turns.length?await this.compileSourceClaims(turns,records,undefined,input.proposal,input.purpose):{
      claims:[],dispositions:records.map(r=>({id:r.id,verdict:'uncertain' as const,claimIndexes:[],reason:'没有可验证的原话来源，原件保留待确认',question:`关于“${parseMemoryCardText(r.memory).title}”，你希望长期保留的确切内容是什么？`})),questions:[]};
    // No model-generated text is applied before the complete proposal has been reviewed and persisted.
    const plan={id:signature,policy:3,policyHash,promptRevision:createHash('sha256').update(JSON.stringify(currentMemoryPolicyTexts())).digest('hex'),ownerPromptRevision,sourceRunKey,bases,turns,compilation,input,createdAt:new Date().toISOString(),state:'prepared',claimIds:{} as Record<string,string>,finished:[] as string[]};
    this.store.setState(key,JSON.stringify(plan));return plan;
  }

  async applySourceRepair(id:string):Promise<any>{
    if(!/^[a-f0-9]{64}$/.test(id))throw new Error('修正计划ID无效');
    return this.serializeWrite(async()=>{
      if(JSON.parse(this.store.getState('lan.active.sessions.v1')||'[]').length)throw new Error('当前有活动通话，暂不应用存量修正');
      if(!this.memory)throw new Error('Mem0 尚未配置');
      const key='mem0.source-plan.v1.'+id;const raw=this.store.getState(key);if(!raw)throw new Error('修正计划不存在');
      const plan=JSON.parse(raw);if(plan.state==='completed')return plan.result;if(plan.policy!==3)throw new Error('修正策略已升级，旧未提交方案保留，请重新规划');
      if(plan.ownerPromptRevision!==new OwnerPromptStore(this.store).read().revision)throw new Error('用户维护的设定已变化，旧计划未应用，请重新规划');
      if(plan.promptRevision!==createHash('sha256').update(JSON.stringify(currentMemoryPolicyTexts())).digest('hex'))throw new Error('提示词配置已变化，旧计划未应用，请重新规划');
      const compilation=parseSourceCompilation(JSON.stringify(plan.compilation),hydrateMemoryTurns(this.store,plan.turns),plan.bases.map((b:any)=>b.id),undefined,plan.bases,Boolean(this.getMinorRoleRecord()));
      const ledger=readLedger(this.store);
      for(const base of plan.bases){const r=ledger.records[base.id];
        if(!r||r.status==='retracted'||r.version!==base.version&&!(r.version===base.version+1&&r.metadata.sourceRepairPlan===id&&r.metadata.sourceRepairExpectedHash===createMemoryFingerprint(r.memory))||r.memory&&r.version===base.version&&createMemoryFingerprint(r.memory)!==base.hash)throw new Error('计划生成后记忆已修改或删除，未覆盖，请重新规划');
      }
      const save=()=>this.store.setState(key,JSON.stringify(plan));
      plan.rejectedClaims ||= {};
      const affectedBy=(index:number)=>compilation.dispositions.filter(d=>d.claimIndexes.includes(index));
      for(let index=0;index<compilation.claims.length;index++){
        if(plan.claimIds[index]||plan.rejectedClaims[index])continue;
        const claim=compilation.claims[index];const card={...parseMemoryCardText(claim.memory),kind:claim.kind};
        const owners=affectedBy(index);
        const single=owners.find(d=>d.verdict==='supported'&&d.claimIndexes.length===1);
        const owner=single?readLedger(this.store).records[single.id]:undefined;
        // A verified imported candidate has never had a vector projection. Keep its
        // UUID as provenance and create the reviewed projection through normal add.
        const prior=owner&&this.isIndependentImportCandidate(owner)?undefined:owner;
        const sources=sourcesFor(claim.evidence,plan.turns);
        if(Object.values(readLedger(this.store).records).some(r=>r.status==='retracted'&&r.world===claim.semantics.world&&r.subject===claim.semantics.subject
          &&r.sources.some(old=>sources.some(next=>old.turnId===next.turnId&&old.sessionId===next.sessionId))))throw new Error('来源关联用户已撤回的记忆，保留待核对，不以新措辞复活');

        const metadata:Record<string,unknown>={...claim.semantics,source:'source-repair',sourceRepairPlan:id,sourceRepairClaim:index,replaceSupportSources:true,
          contextTurns:plan.turns,evidence:claim.evidence,sources,contextEvidence:claim.contextEvidence,sourceRepairExpectedHash:createMemoryFingerprint(serializeMemoryCardText(card)),semanticReviewed:true,evidenceStatus:'direct',status:'current',
          derivedFromIds:owners.map(d=>d.id),language:'zh-CN'};
        assertMemorySourcesEligible(this.store,metadata);
        if(!validateMemoryWrite(card,metadata))throw new Error(memoryWriteProblem(card,metadata)?.reason||'逐项来源校验未通过');
        if(!await this.allowedByStoredRules(card,metadata)){plan.rejectedClaims[index]=String(metadata.rejectionReason||'现有记忆规则拒绝修正');save();continue;}
        const full=serializeMemoryCardText(card);const fp=createMemoryFingerprint(full);
        if(this.store.getState('mem0.card.deleted.v1.'+fp))throw new Error('用户已删除该记忆，不得用改写修正复活');
        if(prior){
          const current=await this.memory.get(prior.id);
          if(!current?.memory||current.memory!==prior.memory&&!(current.metadata?.sourceRepairPlan===id&&current.metadata?.source==='source-repair'&&current.memory===serializeMemoryCardText(card)))throw new Error('权威记录与索引不一致，未覆盖');
          const unchanged=prior.memory===full&&JSON.stringify(prior.sources)===JSON.stringify(sources)
            &&['subject','world','category','priority','lifecycle'].every(k=>(prior as any)[k]===metadata[k])&&prior.evidenceStatus==='direct'&&prior.status==='current';
          if(!unchanged){
            if(current.memory!==full||current.metadata?.sourceRepairPlan!==id)await this.memory.update(prior.id,{text:full,metadata:{...current.metadata,...metadata,mutationInputSha256:exactMemoryHash(full),writeOutputSha256:exactMemoryHash(full)}});
            const actual=await this.memory.get(prior.id);if(actual?.memory!==full)throw new Error('来源修正回读正文不匹配，未确认完成');
            await this.captureRecord(prior.id);
          }
          plan.claimIds[index]=prior.id;this.recordApplied(fp,prior.id,full);
        }else{
          // Resume projection-before-ledger crashes using durable provenance, not a guessed text match.
          const all=await this.readAllMemoryRecords();
          const recovered=all.results?.find(r=>r.metadata?.sourceRepairPlan===id&&r.metadata?.sourceRepairClaim===index);
          if(recovered?.id){if(recovered.memory!==full)throw new Error('来源修正恢复正文不匹配，未确认完成');await this.captureRecord(recovered.id);plan.claimIds[index]=recovered.id;}
          else{
            await this.addWithFingerprint(full,{...metadata,kind:claim.kind});
            const ids=JSON.parse(this.store.getState('mem0.card.ids.v1.'+fp)||'[]');if(!ids[0])throw new Error('新记忆缺少写入回执');
            plan.claimIds[index]=ids[0];
          }
        }
        save();
      }
      const recordKind=(targetId:string)=>readLedger(this.store).records[targetId]?.kind;
      for(const d of compilation.dispositions){
        if(plan.finished.includes(d.id))continue;
        if(d.verdict==='supported'&&!d.claimIndexes.length&&recordKind(d.id)==='rule'){plan.finished.push(d.id);save();continue;}
        if(d.claimIndexes.some(i=>plan.claimIds[i]===d.id)){plan.finished.push(d.id);save();continue;}
        const record=readLedger(this.store).records[d.id];if(!record)throw new Error('目标记录消失');
        const rejected=d.claimIndexes.filter(i=>plan.rejectedClaims[i]);
        const status=d.verdict==='uncertain'||d.verdict==='replace'&&Boolean(d.question)||rejected.length?'candidate':'historical';
        const indexed=await this.memory.get(d.id);
        if(!indexed?.memory&&this.isIndependentImportCandidate(record,id)){
          const canonical=readLedger(this.store);
          appendRecord(canonical,{...record,status:status==='candidate'?'candidate':'superseded',recordedAt:new Date().toISOString(),
            evidenceStatus:status==='candidate'?'conflicted':record.evidenceStatus,metadata:{...record.metadata,status,
              sourceRepairPlan:id,sourceRepairExpectedHash:createMemoryFingerprint(record.memory),sourceRepairReason:rejected.length?rejected.map(i=>plan.rejectedClaims[i]).join('；'):d.reason,
              replacedByIds:d.claimIndexes.map(i=>plan.claimIds[i]).filter(Boolean),...(d.question?{sourceRepairQuestion:d.question}:{})}});
          commitLedger(this.store, canonical);plan.finished.push(d.id);save();continue;
        }
        if(!indexed?.memory)throw new Error('待修正原件索引缺失');
        if(indexed.metadata?.sourceRepairPlan!==id||indexed.metadata?.status!==status)await this.memory.update(d.id,{metadata:{...indexed.metadata,status,evidenceStatus:status==='candidate'?'conflicted':record.evidenceStatus,
          sourceRepairPlan:id,sourceRepairExpectedHash:createMemoryFingerprint(record.memory),sourceRepairReason:rejected.length?rejected.map(i=>plan.rejectedClaims[i]).join('；'):d.reason,replacedByIds:d.claimIndexes.map(i=>plan.claimIds[i]).filter(Boolean),
          ...(d.question?{sourceRepairQuestion:d.question}:{})}});
        await this.captureRecord(d.id);plan.finished.push(d.id);save();
      }
      const allQuestions=[...new Map([...compilation.questions,...compilation.dispositions.filter(d=>d.question).map(d=>({reason:d.reason,question:d.question!,targetId:d.id}))].map(q=>[q.question,q])).values()];
      const blockedQuestions=allQuestions.filter(q=>Object.keys(plan.rejectedClaims).length>0||Boolean(this.getMinorRoleRecord())&&sexualizedRoleMemory(q.question+' '+q.reason));
      const questions=allQuestions.filter(q=>!blockedQuestions.includes(q));
      const pending: any[]=JSON.parse(this.store.getState('mem0.source-questions.v1')||'[]');
      for(const q of pending)if(q.status==='pending'&&q.planId!==id&&q.input?.ids?.length&&q.input.ids.every((target:string)=>plan.bases.some((b:any)=>b.id===target))){q.status='superseded';q.supersededByPlan=id;}
      for(const q of questions)if(!pending.some(p=>p.status==='pending'&&p.question===q.question))pending.push({...q,planId:id,input:plan.input,status:'pending'});
      for(const q of blockedQuestions)pending.push({...q,planId:id,input:plan.input,status:'blocked_by_rule',reason:'本批存在明确规则拒绝，不能通过用户再次确认绕过；具体回执保留在计划中。'+q.reason});
      this.store.setState('mem0.source-questions.v1',JSON.stringify(pending));
      plan.state='completed';this.store.setState(plan.sourceRunKey,JSON.stringify({planId:id,versions:Object.fromEntries(plan.bases.map((b:any)=>[b.id,readLedger(this.store).records[b.id].version]))}));plan.result={id,state:'completed',claimIds:plan.claimIds,rejectedClaims:plan.rejectedClaims,reviewed:plan.bases.length,questions,blockedQuestions:blockedQuestions.length};save();return plan.result;
    });
  }

  async importSourceArchive(items:Array<{sourceId:string;origin:string;original:DreamTurn}>){
    return this.serializeWrite(async()=>{
      if(!Array.isArray(items)||items.length>200||JSON.stringify(items).length>300000)throw new Error('原话归档批次超出上限');
      const archive:Record<string,any>=JSON.parse(this.store.getState('mem0.source-archive.v1')||'{}');
      let imported=0;
      for(const item of items){
        if(!/^desktop:[A-Za-z0-9:-]{1,180}$/.test(item.sourceId)||item.origin!=='desktop-original'||!['user','assistant'].includes(item.original.role)||typeof item.original.content!=='string'||item.original.content.length>20000)throw new Error('原话归档身份或正文无效');
        const hash=createHash('sha256').update(JSON.stringify(item)).digest('hex');
        if(archive[item.sourceId]){if(archive[item.sourceId].hash!==hash)throw new Error('原话归档冲突，不允许覆盖');continue;}
        archive[item.sourceId]={...item,hash,turn:{...item.original,id:item.sourceId,sessionId:'desktop:'+item.original.sessionId},receivedAt:new Date().toISOString()};imported++;
      }
      this.store.setState('mem0.source-archive.v1',JSON.stringify(archive));return {imported,total:Object.keys(archive).length};
    });
  }

  sourceRepairQuestions(){return JSON.parse(this.store.getState('mem0.source-questions.v1')||'[]');}

  /** Keep complete source records and their identities, never slices of original text. */
  private liveSourceWindow(turns:DreamTurn[],focus?:string,required:string[]=[]):DreamTurn[]{
    if(turns.length<=400 && JSON.stringify(turns).length<=160000)return turns;
    const selected=new Set<number>();let size=2;
    const retain=(i:number,required=false)=>{const cost=JSON.stringify(turns[i]).length+1;if(selected.has(i))return;if(selected.size>=400||size+cost>160000){if(required)throw new Error('当前保存请求及其原始来源超过单批上限');return;}selected.add(i);size+=cost;};
    for(const content of required){const i=turns.findIndex(t=>t.role==='user'&&t.content===content);if(i<0)throw new Error('缺少必要用户原话来源');retain(i,true);}
    // Focus and nearby clarification/request records must survive the recent-history budget.
    for(let i=turns.length-1;i>=0;i--)if(focus!==undefined&&turns[i].role==='user'&&turns[i].content===focus){retain(i,true);for(let j=Math.max(0,i-4);j<=Math.min(turns.length-1,i+4);j++)retain(j,true);break;}
    for(let i=turns.length-1;i>=Math.max(0,turns.length-6);i--)retain(i,true);
    for(let i=turns.length-1;i>=0;i--)retain(i);
    return [...selected].sort((a,b)=>a-b).map(i=>turns[i]);
  }

  /** One bounded recovery pass for dropped source constraints or uncovered explicit intent.
   * Repairs still pass the normal evidence, rules, semantic and final-merge gates. */
  private async extractMemoryCandidates(turns:DreamTurn[],prompt:string,focus?:string,confirmedRequest=false) {
    const allTurns=hydrateMemoryTurns(this.store,turns);
    turns=factualMemoryTurns(allTurns);
    if(!turns.some(t=>t.role==='user'))return {candidates:[],rejected:1,issues:[{code:'asr_source_pending',reason:'语音来源待核对，原件和历史已保留',question:'请用准确名称完整说明需要记住的那句话？'}],extractionAudit:{repairAttempted:false,initialRejected:0,uncovered:[] as string[]}};
    if(turns.length!==allTurns.length)prompt=promptText("memory.memory.12")+buildDreamTranscript(turns)+(focus?promptText("memory.memory.13")+focus:'');
    if(this.sourceCompilation){
      const window=this.liveSourceWindow(turns,focus);
      const targets=(focus===undefined?window.filter(t=>t.role==='user').map(t=>t.content):[focus])
        .filter(text=>isExplicitMemoryRequest(text)||confirmedRequest||explicitCommunicationDirective(text)
          ||/(?:以后|今后|每次|一直|不要|不许).{0,45}(?:说|讲|语音|中文|回答|称呼|打断|故事|记)|我的.{0,8}(?:大学|学校)(?:是|叫)/u.test(text));
      const first=await this.compileSourceClaims(window,[],focus);
      const accepted=(compiled:SourceCompilation)=>compiled.claims.filter(c=>c.semantics.lifecycle!=='session'&&assessMemoryAdmission(c,window).allow);
      // Citation length does not prove object coverage: a full-source citation can
      // still drop the second assertion. Check coordinated objects independently.
      // This is deliberately conservative lexical proof; the compiler also checks
      // meaning and source fidelity. Unknown paraphrases stay incomplete, not lost.
      const requirement=(value:string)=>value.normalize('NFKC').replace(/^(?:请)?(?:帮我)?(?:记住|记下来|保存)[，,:：\s]*/u,'')
        .replace(/^(?:也|还|并且|另外)/u,'').replace(/^(?:用户|用户|我)(?:希望|要求)?/u,'').replace(/[\p{P}\s]/gu,'');
      const missing=(claims:SourceCompilation['claims'])=>targets.filter(text=>{
        const parts=text.split(/[，,。；;](?=\s*(?:也|还|并且|另外|我|不要|不许|必须))/u).map(s=>s.trim()).filter(Boolean);
        const anchored=claims.filter(c=>c.evidence.some(q=>q.trim().length>=2&&text.includes(q)));
        if(parts.length<=1)return !anchored.length;
        return parts.some(part=>!anchored.some(c=>requirement(parseMemoryCardText(c.memory).content).includes(requirement(part))));
      });
      const initialMissing=missing(accepted(first));
      const repairAttempted=initialMissing.length>0;
      const next=repairAttempted?await this.compileSourceClaims(window,[],focus,
        {claims:first.claims,dispositions:[],questions:initialMissing.map(text=>({reason:'遗漏了明确保存对象或持续要求：'+text,question:'请从完整来源补全具体内容；不要新增对用户的重复追问'}))}):first;
      const claims=[...new Map([...accepted(first),...accepted(next)].map(c=>[JSON.stringify([normalizeMemoryIdentity(c.memory),c.semantics]),c])).values()];
      let uncovered=missing(claims);
      // Literal containment is only a cheap coverage signal. Pronoun changes
      // and reordered attributes need a bounded semantic audit, not an automatic
      // failure or a blanket exemption merely because one candidate survived.
      if(uncovered.length && claims.length){
        try {
          const checked=await this.completeChatFn({requested:memoryProvider(this.env),usageStage:'memory.source-coverage',
            system:promptText('memory.source-coverage'),user:JSON.stringify({requirements:uncovered,claims:claims.map(c=>({memory:c.memory,evidence:c.evidence,semantics:c.semantics}))}),webSearch:false,env:this.env});
          const value=JSON.parse(checked.text) as {coverage?:unknown};
          if(!Array.isArray(value.coverage)||value.coverage.length!==uncovered.length)throw Error('保存对象覆盖核查不完整');
          const seen=new Set<string>(),covered=new Set<string>();
          for(const row of value.coverage){
            if(!row||typeof row!=='object')throw Error('保存对象覆盖核查无效');
            const item=row as {source?:unknown;covered?:unknown;claimIndexes?:unknown;reason?:unknown};
            if(typeof item.source!=='string'||!uncovered.includes(item.source)||seen.has(item.source)||typeof item.covered!=='boolean'
              ||typeof item.reason!=='string'||!item.reason.trim()||!Array.isArray(item.claimIndexes))throw Error('保存对象覆盖核查来源无效');
            seen.add(item.source);
            const source=item.source;
            if(item.claimIndexes.some(i=>!Number.isInteger(i)||i<0||i>=claims.length
              ||!claims[i].evidence.some(q=>q.trim().length>=2&&source.includes(q))))throw Error('保存对象覆盖核查引用无效');
            if(item.covered){if(!item.claimIndexes.length)throw Error('保存对象完整覆盖缺少命题');covered.add(item.source);}
          }
          uncovered=uncovered.filter(source=>!covered.has(source));
        } catch { /* Preserve incomplete coverage and valid independent candidates on audit failure. */ }
      }
      const questions=next.questions;
      const issues:Array<{code:string;reason:string;question?:string;retryable?:boolean}>=questions.map(q=>({code:'source_uncertain',reason:q.reason,question:q.question}));
      const claimIdentity=(claim:Pick<SourceClaim,'memory'|'kind'|'semantics'>)=>JSON.stringify([
        normalizeMemoryIdentity(claim.memory),claim.kind,Object.entries(claim.semantics).sort(([a],[b])=>a.localeCompare(b))]);
      const verifiedRepairs=new Set(repairAttempted?accepted(next).map(claimIdentity):[]);
      const unresolvedInitial=(first.rejectedClaims||[]).filter(item=>!item.candidate||!verifiedRepairs.has(claimIdentity(item.candidate)));
      const rejectedClaims=[...new Map([...unresolvedInitial,...(next.rejectedClaims||[])].map(item=>[JSON.stringify(item),item])).values()];
      for(const item of rejectedClaims)issues.push({code:'source_claim_rejected',reason:`第 ${item.index+1} 项候选未通过来源核验：${item.reason}；该项未写入，原话保留`,retryable:true});
      if(uncovered.length)issues.push({code:'empty_extraction',reason:'明确保存对象或持续要求尚未完整提取，原话保留待重试，无需重复确认',retryable:true});
      return {candidates:claims.map(c=>{const admission=assessMemoryAdmission(c,window);return {memory:c.memory,kind:c.kind,evidence:c.evidence,
        semantics:{...c.semantics,...(admission.retention==='active'&&c.semantics.lifecycle==='durable'?{lifecycle:'active'}:{}),
          sourceCompilationVerified:true,replaceSupportSources:true,verifiedClaimMemory:c.memory,contextEvidence:c.contextEvidence,contextTurns:window}}}),
        rejected:issues.length,issues,extractionAudit:{repairAttempted,initialRejected:first.questions.length+(first.rejectedClaims?.length??0),initialClaimRejections:first.rejectedClaims||[],uncovered}};
    }

    const users=turns.filter(t=>t.role==='user').map(t=>t.content);
    const parse=(raw:string)=>{
      const audit=auditDreamCandidates(raw,users);
      const candidates:typeof audit.candidates=[];
      for(const candidate of audit.candidates){
        if(!claimHasMemoryValue(candidate)){audit.rejected++;continue;}
        const reason=sourceFidelityProblem({...parseMemoryCardText(candidate.memory),kind:candidate.kind},{evidence:candidate.evidence,contextTurns:turns});
        if(reason){audit.rejected++;audit.issues.push({code:'evidence_scope',reason});}else candidates.push(candidate);
      }
      return {...audit,candidates};
    };
    const first=await this.completeChatFn({usageStage:'memory.extract',requested:memoryProvider(this.env),system:promptText("memory.extraction"),user:prompt,webSearch:false,env:this.env});
    const initial=parse(first.text);
    const fidelityRejected=initial.issues.some(issue=>issue.code==='evidence_scope');
    // Ordinary punctuation may separate a referent from “以后就这样讲”; keep that
    // whole source together. Only a new explicit save request opens a new target.
    const targets=(focus===undefined?users:[focus]).flatMap(text=>text.split(/[；;](?=\s*(?:也|还|另外|并且)?(?:请)?(?:帮我)?记住)|(?=(?:也|还|另外|并且)(?:请)?(?:帮我)?记住)/u).map(s=>s.trim()).filter(Boolean)).filter(text=>isExplicitMemoryRequest(text)||confirmedRequest
      ||/(?:以后|今后|每次|不要|不许).{0,40}(?:说|讲|查|回答|称呼|催|音量|打断|记)|(?:我的|我是).{0,24}(?:学校|大学|名字|前女友|前男友|研究|从事)/u.test(text));
    const uncovered=(candidates:typeof initial.candidates)=>targets.filter(text=>!candidates.some(c=>c.evidence.some(q=>text.includes(q))));
    if(!fidelityRejected&&(!targets.length||!initial.rejected&&!uncovered(initial.candidates).length))return {...initial,extractionAudit:{repairAttempted:false,initialRejected:initial.rejected,uncovered:[] as string[]}};
    const repaired=await this.completeChatFn({usageStage:'memory.extract',requested:memoryProvider(this.env),system:promptText("memory.extraction"),
      user:JSON.stringify({contextTurns:turns,currentUserText:focus,sourceTargets:targets,firstPass:first.text,issues:initial.issues,
        correction:promptText("memory.memory.14")+(focus===undefined?'':promptText("memory.memory.15"))}),webSearch:false,env:this.env});
    const next=parse(repaired.text);
    const candidates=[...new Map([...initial.candidates,...next.candidates].map(c=>[normalizeMemoryIdentity(c.memory),c])).values()];
    const missing=uncovered(candidates);
    if(missing.length&&!next.rejected&&(focus===undefined||!candidates.length)){next.rejected++;next.issues.push({code:'empty_extraction',reason:'明确的保存对象或长期要求尚未得到完整提取，原话已保留待核对',question:'请把希望保存的具体内容完整说一遍？'});}
    return {...next,candidates,extractionAudit:{repairAttempted:true,initialRejected:initial.rejected,uncovered:missing}};
  }

  async rememberTurn(user: string, assistant: string, contextTurns: DreamTurn[] = [{ role: "user", content: user }, { role: "assistant", content: assistant }], confirmationEvidence: string[] = [], confirmedRequest = false): Promise<MemoryWriteReceipt> {
    return withUsageContext({trigger:'instant',stage:'memory.instant',sessionId:contextTurns.find(t=>t.sessionId)?.sessionId,jobId:randomUUID()},()=>this.rememberTurnScoped(user,assistant,contextTurns,confirmationEvidence,confirmedRequest));
  }
  private async rememberTurnScoped(user:string,assistant:string,contextTurns:DreamTurn[],confirmationEvidence:string[],confirmedRequest:boolean):Promise<MemoryWriteReceipt> {
    if (!this.memory) return memoryWriteReceipt({ failed: 1, reasons: ["Mem0 尚未配置"] });
    try{
      contextTurns=hydrateMemoryTurns(this.store,contextTurns);
      assertMemorySourcesEligible(this.store,{contextTurns,evidence:[user]});
    }catch(error){return memoryWriteReceipt({rejected:1,issues:[{code:'asr_source_pending',reason:error instanceof Error?error.message:String(error)}]});}
    if (!contextTurns.some(t => t.role === "user" && shouldConsiderLongTermMemory(t.content))) return memoryWriteReceipt();
    const receipt = memoryWriteReceipt();
    try {
      await this.reviewWithFreshEvidence(user, contextTurns);
      const audit = await this.extractMemoryCandidates(contextTurns,
        promptText("memory.memory.16", { "buildDreamTranscript_contextTurns": buildDreamTranscript(contextTurns), "JSON_stringify_user": JSON.stringify(user) }),user,confirmedRequest);
      receipt.extractionAudit=audit.extractionAudit;
      const candidates = audit.candidates.filter(candidate => candidate.evidence.some(quote => user.includes(quote)));
      const unrelated = audit.candidates.length - candidates.length;
      receipt.rejected += audit.rejected + unrelated;
      receipt.issues = [...(receipt.issues || []), ...audit.issues];
      if(audit.issues.some(issue=>'retryable' in issue&&issue.retryable))receipt.failed++;
      if(unrelated) receipt.issues.push({code:'current_focus',reason:'候选只引用了旧对话，不能确认是这次要求保存的内容',question:'请明确这次希望保存的具体内容？'});
      if((isExplicitMemoryRequest(user) || confirmedRequest) && !audit.rejected && !candidates.length) {
        receipt.rejected++;receipt.issues.push({code:'empty_extraction',reason:'没有提取到明确的保存对象或可核实的内容',question:'请把希望保存的具体内容完整说一遍？'});
      }
      if (unrelated) receipt.reasons.push(`${unrelated} 条候选只引用旧对话，未包含当前用户原话证据`);
      if (audit.rejected) receipt.reasons.push(`${audit.rejected} 条候选未通过用户原话来源、置信度或长期内容校验`);
      for (const candidate of candidates) {
        const card = { ...parseMemoryCardText(candidate.memory), kind: candidate.kind };
        const metadata = { ...candidate.semantics, source: "conversation", semanticReviewed:candidate.semantics?.sourceCompilationVerified===true, currentUserText: user, evidence: [...candidate.evidence,...confirmationEvidence.filter(q=>!isExplicitMemoryRequest(q) && contextTurns.some(t=>t.role==='user' && t.content===q))], contextTurns, language: "zh-CN", trusted: false, rejectionReason: "" };
        const outcome = await this.reconcileAndWrite(card, metadata);
        this.addOutcome(receipt, outcome, card, metadata.rejectionReason, metadata);
      }
    } catch (error) {
      receipt.failed += 1;
      receipt.reasons.push(error instanceof Error ? error.message : String(error));
      (receipt.issues ||= []).push({code:/JSON|数组|有效卡片/.test(receipt.reasons.at(-1)!)?'invalid_provider_response':'provider_failure',reason:'保存服务暂时未完成处理，原内容已保留待重试，无需重复确认',retryable:true});
      this.reportError(receipt.reasons.at(-1)!);
    }
    return memoryWriteReceipt(receipt);
  }

  /** A session-scoped clarification queue, deliberately excluded from factual recall. */
  private memoryStatus(sessionId:string): {receipt?:MemoryWriteReceipt;feedback:string;systemContext:string} {
    const turns=typeof this.store.listSessionTurns==='function'?this.store.listSessionTurns(sessionId):[];
    const ids=[...new Set<string>([...JSON.parse(this.store.getState('mem0.turn-write.index.v1')||'[]'),...turns.flatMap(t=>t.operationId?[t.operationId]:[])])];
    for(const id of ids.reverse()){
      const raw=this.store.getState('mem0.turn-write.v1.'+id);
      const state=raw?JSON.parse(raw):undefined;
      const job=typeof this.store.getMemoryInstructionJob==='function'?this.store.getMemoryInstructionJob(id):undefined;
      if((state?.input.sessionId||job?.sessionId)!==sessionId)continue;
      const receipt:MemoryWriteReceipt|undefined=state?.receipt || job?.receipt;
      // Ordinary observation also has durable empty receipts. It must not hide
      // the explicit save the question refers to.
      if(state?.receipt && !isExplicitMemoryRequest(state.input.userText) && !state.input.clarification
        && !receipt?.written && !receipt?.existing && !receipt?.rejected && !receipt?.failed)continue;
      const processing=state?!state.receipt:job?.status==='pending'||job?.status==='processing';
      if(!processing&&receipt?.cardIds.length){
        const ledger=readLedger(this.store);let changed=false,unresolved=false;
        const seen=new Set<string>(),current:string[]=[];
        const visit=(id:string)=>{
          if(seen.has(id)){unresolved=true;return;}seen.add(id);
          const record=ledger.records[id];
          if(!record){unresolved=true;return;}
          if(record.status==='current'&&(!record.validTo||Date.parse(record.validTo)>Date.now())){current.push(parseMemoryCardText(record.memory).content);return;}
          changed=true;
          const replacements=record.status==='superseded'&&Array.isArray(record.metadata.replacedByIds)?record.metadata.replacedByIds:[];
          if(!replacements.length||seen.size>32){unresolved=true;return;}
          for(const next of replacements)if(typeof next==='string')visit(next);else unresolved=true;
        };
        for(const cardId of receipt.cardIds)visit(cardId);
        if(changed){
          const feedback=!unresolved&&current.length?'这条记忆后来已按来源修正，目前保存的是：'+[...new Set(current)].map(text=>'「'+text+'」').join('；')+'。':'上一条保存记录后来已修改或失效，不能再按旧回执确认原内容。';
          return {feedback,systemContext:'这是只读状态查询，历史回执不可冒充当前内容。'+feedback};
        }
      }
      const feedback=processing?'刚才那件事我还在核对，暂时还不能说已经记下。':receipt?memoryWriteFeedback(receipt):job?.status==='failed'?'刚才那件事我没能记下，不能答应用户已经记住。':'刚才那件事我还没法核实，暂时不能说已经记下。';
      return {...(!processing&&receipt?{receipt}:{}),feedback,systemContext:'用户只在询问上一条记忆保存状态，不是新的保存指令，不要再次保存。实际状态：'+feedback};
    }
    const feedback='我这会儿还没法核实这件事，不能答应用户已经记下。';
    return {feedback,systemContext:'这是只读的记忆状态追问，不要发起新保存。'+feedback};
  }

  prepareMemoryTurn(input: {sessionId:string;responseId:string;userText:string;turns?:DreamTurn[]}): Promise<{receipt?:MemoryWriteReceipt;systemContext?:string;feedback?:string}> {
    // Status must not wait behind the write whose result the user is asking about.
    if(isMemoryStatusQuestion(input.userText))return Promise.resolve(this.memoryStatus(input.sessionId));
    const cacheKey='mem0.turn-feedback.v1.'+input.responseId;
    const saved=this.store.getState(cacheKey);
    if(saved) { const result=JSON.parse(saved); return Promise.resolve(result.sessionId===input.sessionId && result.userText===input.userText?result.output:{}); }
    const active=this.preparationWrites.get(input.responseId);if(active)return active.then(()=>this.prepareMemoryTurn(input));
    const queued=(this.sessionPreparations.get(input.sessionId)||Promise.resolve()).catch(()=>undefined).then(async()=>{
      const learning=await learnAsrConfirmation(this.store,input,async(system,user)=>(await this.completeChatFn({usageStage:'asr.confirmation-learning',requested:memoryProvider(this.env),system,user,webSearch:false,env:this.env,signal:AbortSignal.timeout(4000)})).text);
      const result=await this.prepareMemoryTurnInternal(input);
      return learning?{...result,systemContext:[learning,result.systemContext].filter(Boolean).join('\n')}:result;
    });
    this.sessionPreparations.set(input.sessionId,queued);
    void queued.finally(()=>{if(this.sessionPreparations.get(input.sessionId)===queued)this.sessionPreparations.delete(input.sessionId);}).catch(()=>undefined);
    const operation=queued.then(output=>{if(Object.keys(output).length)this.store.setState(cacheKey,JSON.stringify({sessionId:input.sessionId,userText:input.userText,output}));return output;}).finally(()=>this.preparationWrites.delete(input.responseId));
    this.preparationWrites.set(input.responseId,operation);return operation;
  }

  private async prepareMemoryTurnInternal(input: {sessionId:string;responseId:string;userText:string;turns?:DreamTurn[]}): Promise<{receipt?:MemoryWriteReceipt;systemContext?:string;feedback?:string}> {
    const currentTurns=typeof this.store.listSessionTurns==='function'?this.store.listSessionTurns(input.sessionId):input.turns||[];
    const currentSource=currentTurns.find(t=>t.role==='user'&&t.operationId===input.responseId);
    if(currentSource){
      try{
        const recognition=readRecognitionEvidence(this.store,currentSource);
        if(recognition?.status==='pending'){
          const explicitSave=isExplicitMemoryRequest(input.userText)||Boolean(resolveContextualPreferenceCorrection(input.userText,currentTurns.map(t=>t===currentSource?{...t,recognition:undefined}:t)));
          if(!explicitSave)return {systemContext:promptText("memory.memory.17")};
          const receipt=memoryWriteReceipt({rejected:1,issues:[{code:'asr_source_pending',reason:'语音识别原话尚待确认，原文已保留'}]});
          return {receipt,feedback:'原话已保留；这条尚未作为确定事实保存。',systemContext:promptText("memory.memory.18")};
        }
      }catch{return {receipt:memoryWriteReceipt({rejected:1,reasons:["识别证据状态无法核验，原话保留待确认"]}),systemContext:promptText("memory.memory.20")};}
    }
    const sourcePending=this.sourceRepairQuestions().filter((q:any)=>q.status==='pending');
    const recent=input.turns || (typeof this.store.listSessionTurns==='function'?this.store.listSessionTurns(input.sessionId):[]);
    const previousAssistant=[...recent].reverse().find(t=>t.role==='assistant');
    const asked=sourcePending.find((q:any)=>previousAssistant?.content.includes(q.question));
    if(asked&&/^(?:取消|不用核对|以后再说|先不核对)[。！!\s]*$/.test(input.userText)){
      const all=this.sourceRepairQuestions();const q=all.find((p:any)=>p.planId===asked.planId&&p.question===asked.question);if(q)q.status='deferred';this.store.setState('mem0.source-questions.v1',JSON.stringify(all));
      return {feedback:'已暂缓这条核对，原话和旧记录保留，不会当作已确认事实。'};
    }
    if(asked&&!/[？?]$/.test(input.userText)&&!/^(?:不知道|不确定|以后再说|先不确定)[。！!\s]*$/.test(input.userText)){
      if(/^(?:对|是|是的|不是|不对|确认)[。！!\s]*$/.test(input.userText))return {feedback:'这条还需要确切内容：'+asked.question};
      try{const relevance=await this.completeChatFn({usageStage:'memory.confirmation-check',requested:memoryProvider(this.env),system:promptText("memory.memory.21"),user:JSON.stringify({question:asked.question,answer:input.userText}),webSearch:false,env:this.env});if(JSON.parse(relevance.text).related!==true)return {};}catch{return {};}
      this.store.setState('mem0.source-clarification.v1.'+input.responseId,JSON.stringify({planId:asked.planId,question:asked.question,answer:input.userText,sessionId:input.sessionId}));

      const ids=(asked.input.ids as string[]).filter(id=>{const r=readLedger(this.store).records[id];return r&&!['superseded','retracted'].includes(r.status)});
      const latest=[...recent].reverse().find(t=>t.role==='user'&&t.content===input.userText);
      const clarification={sourceId:`chat:${input.sessionId}:${latest?.id??input.responseId}`,question:asked.question,answer:input.userText};
      try{
        const plan=await this.planSourceRepair({...asked.input,ids,confirmations:[...(asked.input.confirmations||[]),clarification]});
        const result=await this.applySourceRepair(plan.id);
        const all=this.sourceRepairQuestions();const now=all.find((q:any)=>q.planId===asked.planId&&q.question===asked.question);if(now)now.status='answered';
        this.store.setState('mem0.source-questions.v1',JSON.stringify(all));
        const rejected=Object.values(result.rejectedClaims||{});const written=Object.keys(result.claimIds||{}).length;
        const receipt=memoryWriteReceipt({written,rejected:rejected.length+result.questions.length,issues:[...rejected,...result.questions.map((q:{reason:string})=>q.reason)].map(reason=>({code:'source_uncertain',reason}))});
        const feedback=written||receipt.rejected?memoryWriteFeedback(receipt):'已核对并保留原有记录，没有新增记忆。';
        return {receipt,feedback,systemContext:promptText("memory.memory.30")+JSON.stringify({status:receipt.status,written,feedback})+promptText("memory.memory.31")};
      }catch(error){return {feedback:'这次核对尚未完成，你的补充原话已保留，稍后可重试。',systemContext:promptText("memory.memory.29")};}
    }
    type Pending={id:string;original:string;turns:DreamTurn[];receipt:MemoryWriteReceipt;question?:string;confirmable?:boolean;confirmText?:string;retryText?:string};
    const key='mem0.clarification.v1.'+input.sessionId;
    let pending:Pending[]=JSON.parse(this.store.getState(key)||'[]');
    const text=input.userText.trim();
    const turns=(input.turns || (typeof this.store.listSessionTurns==='function'?this.store.listSessionTurns(input.sessionId):[])).filter(t=>!t.sessionId || t.sessionId===input.sessionId);
    const correctionTurns=turns.map(turn=>{
      if(turn.role!=='user')return turn;
      try{const proof=readRecognitionEvidence(this.store,turn);return {...turn,recognition:proof?{id:proof.id,status:proof.status}:turn.recognition?{...turn.recognition,status:'pending' as const}:undefined};}
      catch{return {...turn,recognition:{id:'unverified',status:'pending' as const}};}
    });
    const preferenceCorrection=resolveContextualPreferenceCorrection(input.userText,correctionTurns);
    const explicit=Boolean(preferenceCorrection)||isExplicitMemoryRequest(text,turns.slice(-6).filter(t=>t.content.trim()!==text).map(t=>t.content).join('\n'));
    const lastAssistant=[...turns].reverse().find(t=>t.role==='assistant');
    // Stored questions predate spoken style changes; both authored forms refer
    // to the same pending source, never an arbitrary model paraphrase.
    const wasAsked=(p:Pending)=>Boolean(p.question&&lastAssistant&&(lastAssistant.content.includes(p.question)
      ||p.receipt.issues?.some(issue=>{const question=memoryConversationQuestion(issue);return question&&lastAssistant.content.includes(question);})));
    const target=[...pending].reverse().find(wasAsked) || pending.at(-1);
    const directlyAsked=Boolean(target&&wasAsked(target));
    const finish=(receipt:MemoryWriteReceipt)=>{const feedback=memoryWriteFeedback(receipt);return {receipt,feedback,systemContext:promptText("memory.memory.30")+JSON.stringify({status:receipt.status,written:receipt.written,existing:receipt.existing,feedback})+promptText("memory.memory.31")};};
    if(!explicit && !target){
      // Topic similarity is not a reason to interrupt a new conversation with an
      // old review queue. Preserve the queue for explicit review and real answers.
      return {};
    }
    if(!explicit && /^(?:取消|撤销|算了|不用保存|不要保存|别记了|不记了)(?:这条|这个|本次|待确认|记忆|请求|保存|了|吧|\s|[。！!])*$/u.test(text)) {
      if(!directlyAsked && !/(?:待确认|记忆|保存|别记|不记)/u.test(text))return {};
      pending=pending.filter(p=>p.id!==target!.id);this.store.setState(key,JSON.stringify(pending));
      return {feedback:"已取消这条待确认记忆，已有记忆保持原样。",systemContext:promptText("memory.memory.34")};
    }
    const short=/^(?:对|是的|是|没错|确认|不是|不对|不确定|不知道)[。！!，,\s]*$/u.test(text);
    const retry=Boolean(target?.receipt.failed && /^(?:再试一次|重新保存|重试保存|再保存一次)[。！!\s]*$/u.test(text));
    const correction=/^(?:更正|纠正|补充|改成|应该是|具体是|我要保存的是|要记住的是|不是.{0,40}而是)/u.test(text);
    if(!explicit && !short && !correction && !retry) {
      if(!directlyAsked || /[？?]$|(?:天气|几点|新闻|吃什么)/u.test(text))return {};
      // Determine relevance only; this resolver cannot supply memory facts or waive write gates.
      try {
        const resolved=await this.completeChatFn({usageStage:'memory.confirmation-check',requested:memoryProvider(this.env),system:promptText("memory.memory.35"),user:JSON.stringify({original:target!.original,question:target!.question,currentUserText:text}),webSearch:false,env:this.env});
        if(JSON.parse(resolved.text).related!==true)return {};
      }catch{return {};}
    }
    if(!explicit && short && !directlyAsked)return {};
    if(!explicit && short && !(target!.confirmable && directlyAsked && /^(?:对|是的|是|没错|确认)[。！!，,\s]*$/u.test(text)))return finish(target!.receipt);
    let selected=!explicit?target:undefined;
    if(explicit && directlyAsked && !/(?:另外|另一个|再记一条)/u.test(text)) {
      try {
        const related=await this.completeChatFn({usageStage:'memory.confirmation-check',requested:memoryProvider(this.env),system:promptText("memory.memory.36"),user:JSON.stringify({original:target!.original,question:target!.question,currentUserText:text}),webSearch:false,env:this.env});
        if(JSON.parse(related.text).related===true)selected=target;
      }catch{/* Keep the earlier pending request until its relationship is established. */}
    }
    const current=selected && (short || retry)?(retry?selected.retryText:undefined) || selected.confirmText || selected.original:text;
    const context:DreamTurn[]=[...(selected?.turns || []),...turns];
    if(selected && !context.some(t=>t.role==='user' && t.content.trim()===selected.original.trim()))context.unshift({role:'user',content:selected.original,sessionId:input.sessionId});
    if(!context.some(t=>t.role==='user' && t.content.trim()===text))context.push({role:'user',content:input.userText,sessionId:input.sessionId});
    let receipt:MemoryWriteReceipt;
    const sourceText=(value:string)=>context.find(t=>t.role==='user'&&t.content.trim()===value.trim())?.content || value;
    const contextual=explicit&&!isExplicitMemoryRequest(text);
    const nearest=contextual?[...context].reverse().find(t=>t.role==='user'&&t.content.trim()!==text):undefined;
    // The command adopts the immediately preceding user statement only; questions and
    // another instruction remain ambiguous and must go through normal clarification.
    const contextualTarget=preferenceCorrection?.previousUserStatement || (nearest&&!isExplicitMemoryRequest(nearest.content)&&!/[？?]$/u.test(nearest.content.trim())?nearest.content:undefined);
    const writeInput={...input,turns:context,...(selected||contextual?{clarification:{request:sourceText(selected?.original || input.userText),target:sourceText(contextualTarget || current),confirmationEvidence:short||contextual?[sourceText(text)]:[]}}:{})};
    receipt=await this.ensureTurnMemory(writeInput);
    if(receipt.failed)receipt=await this.ensureTurnMemory(writeInput);
    if(receipt.failed) {
      receipt.issues=receipt.issues?.length?receipt.issues:[{code:'provider_failure',reason:'保存服务暂时未完成处理，原内容已保留待重试，无需重复确认',retryable:true}];
    } else if(!receipt.written && !receipt.existing && !receipt.issues?.length) {
      receipt=memoryWriteReceipt({...receipt,rejected:Math.max(1,receipt.rejected),issues:[{code:'empty_extraction',reason:'没有找到明确的保存对象或可核实内容',question:'请把希望保存的具体内容完整说一遍？'}]});
    }
    if(selected && !receipt.failed && !receipt.rejected && (receipt.written || receipt.existing))pending=pending.filter(p=>p.id!==selected.id);
    let question=receipt.issues?.find(i=>i.question)?.question;
    if(question && !selected) {
      const issue=receipt.issues?.find(i=>i.question);
      const questions:Record<string,string>={unsupported_commitment:'这件事现在是希望去做、已经约好，还是已经实际完成？',current_focus:'你这次要保存的是刚才哪一句话？',missing_evidence:'你说的保存对象具体指哪件事？',empty_extraction:'你要我记住的“这个”具体指什么？',ungrounded_evidence:'请指出候选里哪一处与你实际说的内容不一致？',invalid_candidate:'这条内容缺少明确对象，你要保存的是谁或哪件事？'};
      question=questions[issue?.code || ''];
      receipt.issues=receipt.issues?.map(i=>i.question?{...i,question:questions[i.code]}:i);
    }
    // A closed question quotes a real user turn, never a model's candidate or paraphrase.
    const deictic=/(?:这个|那个|刚才|这件事|那件事|它|写进去|保存这条)/u.test(text);
    const prior=[...context].reverse().find(t=>t.role==='user' && t.content!==text && !isExplicitMemoryRequest(t.content) && t.content.trim().length>=4 && !/[？?]$/u.test(t.content.trim()));
    const confirmText=explicit && deictic && prior?prior.content:undefined;
    if(question && confirmText) {
      question='你要保存的是你刚才说的「'+confirmText+'」这条内容吗？';
      receipt.issues=receipt.issues?.map(i=>i.question?{...i,question,clarificationSource:confirmText}:i);
    }
    if((receipt.rejected || receipt.failed) && (question || receipt.failed)) {
      const item:Pending={id:selected?.id || input.responseId,original:selected?.original || input.userText,turns:context,receipt,question,confirmable:Boolean(confirmText),confirmText,...(receipt.failed?{retryText:current}:{})};
      const index=pending.findIndex(p=>p.id===item.id);if(index<0)pending.push(item);else pending[index]=item;
    }
    this.store.setState(key,JSON.stringify(pending));
    return finish(receipt);
  }

  /** Durable, idempotent turn receipt. A failed turn gets at most one recovery attempt. */
  ensureTurnMemory(input: { sessionId: string; responseId: string; userText: string; turns?: DreamTurn[]; assistantText?: string; clarification?: {request:string;target:string;confirmationEvidence?:string[]} }): Promise<MemoryWriteReceipt> {
    if(isMemoryStatusQuestion(input.userText))return Promise.resolve(this.memoryStatus(input.sessionId).receipt || memoryWriteReceipt());
    const active = this.turnWrites.get(input.responseId);
    const key = `mem0.turn-write.v1.${input.responseId}`;
    const previous = this.store.getState(key);
    const state:{input:typeof input;attempts:number;receipt?:MemoryWriteReceipt;attemptAudits?:Array<{attempt:number;at:string;audit:NonNullable<MemoryWriteReceipt['extractionAudit']>}>}
      = previous ? JSON.parse(previous) : { input, attempts: 0 };
    if (JSON.stringify([state.input.sessionId, state.input.userText]) !== JSON.stringify([input.sessionId, input.userText])) {
      return Promise.resolve(memoryWriteReceipt({ failed: 1, reasons: ["responseId 已用于不同的记忆请求"] }));
    }
    if (active) return active;
    if (!state.receipt && state.attempts >= 2) {
      state.receipt = memoryWriteReceipt({ failed: 1, reasons: ["保存进程在回执持久化前中断，已达到自动恢复上限，无法确认写入结果"] });
      this.store.setState(key, JSON.stringify(state));
      return Promise.resolve(state.receipt);
    }
    if (state.receipt && (state.receipt.status !== "failed" || state.attempts >= 2)) return Promise.resolve(state.receipt);
    const indexKey = "mem0.turn-write.index.v1";
    const ids = new Set<string>(JSON.parse(this.store.getState(indexKey) || "[]"));
    ids.add(input.responseId);
    this.store.setState(indexKey, JSON.stringify([...ids]));
    state.attempts += 1;
    this.store.setState(key, JSON.stringify(state));
    const operation = Promise.resolve().then(async () => {
      try {
        // Source validation belongs to the durable operation too: a rejected
        // source must leave a receipt, never an apparent interrupted write.
        const storedTurns = typeof this.store.listSessionTurns === "function" ? this.store.listSessionTurns(input.sessionId) : [];
        const turns: DreamTurn[] = [...storedTurns];
        for(const supplied of input.turns || []) {
          if(supplied.sessionId && supplied.sessionId!==input.sessionId)continue;
          const canonical=supplied.id!=null?storedTurns.find(t=>t.id===supplied.id):undefined;
          if(canonical){if(canonical.role!==supplied.role||canonical.content.trim()!==supplied.content.trim())throw new Error('补充来源与已保存原话不一致');continue;}
          if(supplied.id!=null)throw new Error('补充来源的原话 ID 不存在');
          if(turns.some(t=>t.role===supplied.role&&t.content.trim()===supplied.content.trim()))continue;
          // A carried user source may originate in an earlier preparation; preserve its exact text.
          turns.push({...supplied});
        }
        if(!turns.some(t=>t.role==='user' && t.content===input.userText))turns.push({role:'user',content:input.userText});
        const clarification=input.clarification;
        if(clarification && ((!isExplicitMemoryRequest(clarification.request,turns.slice(-8).filter(t=>t.content!==clarification.request).map(t=>t.content).join('\n')) && resolveContextualPreferenceCorrection(clarification.request,turns)?.previousUserStatement!==clarification.target) || !turns.some(t=>t.role==='user' && t.content===clarification.request) || !turns.some(t=>t.role==='user' && t.content===clarification.target)))throw new Error('澄清请求缺少原始用户来源');
        // Contextual corrections carry the prior statement as provenance, but
        // only the current correction is the required write focus. Deictic saves
        // still adopt the prior target exactly as before.
        const contextualCorrection=clarification && clarification.request===input.userText
          ? resolveContextualPreferenceCorrection(input.userText,hydrateMemoryTurns(this.store,turns)) : undefined;
        const target=contextualCorrection?.previousUserStatement===clarification?.target
          ? input.userText : clarification?.target || input.userText;
        const sourceTurns=this.sourceCompilation?this.liveSourceWindow(turns,target,[input.userText,...(clarification?[clarification.request,clarification.target]:[]),...(clarification?.confirmationEvidence || [])]):turns;
        const result = (isExplicitMemoryRequest(target) || clarification) && classifyMemoryKind({ title: "", content: target }) === "rule"
          ? await this.rememberExplicitInstruction(target, input.sessionId, sourceTurns, true, Boolean(clarification))
          : undefined;
        return result ? result.receipt || memoryWriteReceipt({ failed: 1, reasons: ["明确记忆没有返回可验证回执"] }) : await this.rememberTurn(target, input.assistantText || "", sourceTurns,clarification?.confirmationEvidence || [],Boolean(clarification));
      } catch (error) {
        return (error as { memoryReceipt?: MemoryWriteReceipt })?.memoryReceipt || memoryWriteReceipt({ failed: 1, reasons: [error instanceof Error ? error.message : String(error)] });
      }
    }).then(receipt => {
      state.receipt = receipt;
      if(receipt.extractionAudit)(state.attemptAudits??=[]).push({attempt:state.attempts,at:new Date().toISOString(),audit:receipt.extractionAudit});
      this.store.setState(key, JSON.stringify(state));
      return receipt;
    }).finally(() => { this.turnWrites.delete(input.responseId); });
    this.turnWrites.set(input.responseId, operation);
    return operation;
  }

  async resumePendingMemoryMutations():Promise<{recovered:number;failed:number;exhausted:number}> {
    const result={recovered:0,failed:0,exhausted:0};
    const ids:string[]=JSON.parse(this.store.getState('mem0.mutation.index.v2')||'[]');
    for(const id of ids) {
      const raw=this.store.getState(`mem0.mutation.v2.${id}`);if(!raw)continue;
      const pending=JSON.parse(raw);if(pending.status!=='pending')continue;
      // Operator recovery can only resume inside its persisted paid-call budget.
      if(pending.metadata?.recoveryJobId)continue;
      if(pending.attempts>=2) {result.exhausted++;continue;}
      try {await this.reconcileAndWrite(pending.card,pending.metadata);result.recovered++;}catch {result.failed++;}
    }
    return result;
  }

  async resumePendingTurnMemories(): Promise<void> {
    const ids: string[] = JSON.parse(this.store.getState("mem0.turn-write.index.v1") || "[]");
    for (const id of ids) {
      const raw = this.store.getState(`mem0.turn-write.v1.${id}`);
      if (!raw) continue;
      const state = JSON.parse(raw);
      if (!state.receipt || (state.receipt.status === "failed" && state.attempts < 2)) await this.ensureTurnMemory(state.input);
    }
  }

  async dreamSession(sessionId: string, turns: DreamTurn[], onStage?: (stage: "recall" | "extract" | "reconcile", detail: string) => void): Promise<number> {
    const receipt = await this.dreamSessionReceipt(sessionId, turns, onStage);
    if (receipt.failed) throw new Error(receipt.reasons.join("；"));
    return receipt.written;
  }

  /** Fresh audit namespace; preserve ordinary dream checkpoints and failed turn receipts. */
  async recheckHistoricalSession(jobId:string,sessionId:string,turns:DreamTurn[]):Promise<MemoryWriteReceipt> {
    if(!/^[a-f0-9]{64}$/.test(jobId))throw new Error('历史补查任务标识无效');
    if(this.consolidationBusy())throw new Error('正在通话，历史补查稍后继续');
    return this.dreamSessionReceiptLocked(sessionId,turns,undefined,jobId);
  }

  async dreamSessionReceipt(sessionId:string,turns:DreamTurn[],onStage?:(stage:'recall'|'extract'|'reconcile',detail:string)=>void):Promise<MemoryWriteReceipt> {
    const key=createHash('sha256').update(JSON.stringify([sessionId,turns])).digest('hex');
    const active=this.dreamWrites.get(key);if(active)return active;
    const work=this.dreamSessionReceiptLocked(sessionId,turns,onStage).finally(()=>this.dreamWrites.delete(key));
    this.dreamWrites.set(key,work);return work;
  }

  /** Keep the original restart windows. A boundary classifier may supply earlier
   * context to the next window; it cannot create evidence or alter turn IDs. */
  private async dreamSourceWindow(turns: DreamTurn[], segment: ReturnType<typeof dreamSegments>[number]): Promise<DreamTurn[]> {
    if (!this.sourceCompilation || segment.start === 0) return segment.turns;
    const first = Math.max(0, segment.start - 24);
    const candidates = turns.slice(first, segment.start + 4);
    // Only small excerpts are used to find the topic; extraction always receives
    // the original full turns, with playback and ASR metadata intact.
    const boundaries = candidates.map((turn, i) => ({ index: first + i, role: turn.role, text: turn.content.slice(0, 180) }));
    try {
      const reply = await this.completeChatFn({ requested: memoryProvider(this.env), usageStage: 'memory.dream-boundary',
        system: promptText('memory.dream-boundary'), user: JSON.stringify({ start: segment.start, turns: boundaries }), webSearch: false, env: this.env });
      const { topicStart } = JSON.parse(reply.text);
      if (Number.isInteger(topicStart) && topicStart >= first && topicStart < segment.start - 4)
        return turns.slice(topicStart, segment.end);
    } catch { /* Use the existing overlap when the optional boundary estimate is unavailable. */ }
    return segment.turns;
  }

  private async dreamSessionReceiptLocked(
    sessionId: string,
    turns: DreamTurn[],
    onStage?: (stage: "recall" | "extract" | "reconcile", detail: string) => void,
    recoveryJobId?:string,
  ): Promise<MemoryWriteReceipt> {
    if (!this.memory) throw new Error("Mem0 尚未配置，做梦任务会在配置恢复后重试");
    turns=hydrateMemoryTurns(this.store,turns);
    const userTexts = turns
      .filter((turn) => turn.role === "user")
      .map((turn) => turn.content.trim());
    if (!userTexts.some(shouldConsiderLongTermMemory)) return memoryWriteReceipt();

    const receipt = memoryWriteReceipt();
    for (const segment of dreamSegments(turns)) {
      const eligibleContext = this.sourceCompilation && segment.start > 0
        ? turns.slice(Math.max(0, segment.start - 24), segment.end) : segment.turns;
      const digest=createHash('sha256').update(JSON.stringify(eligibleContext)).digest('hex');
      const key=recoveryJobId?`mem0.history-recheck.segment.v1.${recoveryJobId}.${sessionId}.${segment.start}.${digest}`:`mem0.dream.segment.v4.${sessionId}.${segment.start}.${digest}`;
      // Resume an existing v4 decision with its original evidence scope. New
      // decisions use the larger context fingerprint so a corrected source
      // invalidates the boundary and candidate cache together.
      const legacyDigest = createHash('sha256').update(JSON.stringify(segment.turns)).digest('hex');
      const legacyKey = `mem0.dream.segment.v4.${sessionId}.${segment.start}.${legacyDigest}`;
      const previous=this.store.getState(key) || (!recoveryJobId && key !== legacyKey ? this.store.getState(legacyKey) : undefined);
      const checkpoint=previous?JSON.parse(previous):{start:segment.start,end:segment.end,digest};
      if (checkpoint.completed) {
        const saved=checkpoint.receipt as MemoryWriteReceipt;
        receipt.written+=saved.written;receipt.existing+=saved.existing;receipt.rejected+=saved.rejected;
        receipt.cardIds.push(...saved.cardIds);receipt.reasons.push(...saved.reasons);(receipt.issues ||= []).push(...(saved.issues||[]));continue;
      }
      const segmentReceipt=memoryWriteReceipt();
      try {
        onStage?.('recall',`正在复盘原话 ${segment.start+1}–${segment.end}，保留相邻指代上下文`);
        if (!checkpoint.candidates) {
          segment.turns = await this.dreamSourceWindow(turns, segment);
          checkpoint.sourceStart = segment.end - segment.turns.length;
          const segmentUsers=factualMemoryTurns(segment.turns).filter(t=>t.role==='user').map(t=>t.content.trim());
          const existing=segmentUsers.length?await this.search(segmentUsers.join('\n'),20):[];
          onStage?.('extract','正在按完整来源提取本段记忆');
          const audit=await this.extractMemoryCandidates(segment.turns,
            promptText("memory.memory.37", { "buildDreamTranscript_segment_turns": buildDreamTranscript(segment.turns), "existing_join_n": existing.join('\n') }));
          checkpoint.candidates=audit.candidates;checkpoint.rejected=audit.rejected;checkpoint.issues=audit.issues;checkpoint.extractionAudit=audit.extractionAudit;
          this.store.setState(key,JSON.stringify(checkpoint));
        }
        if (Number.isInteger(checkpoint.sourceStart))
          segment.turns = turns.slice(checkpoint.sourceStart, segment.end);
        segmentReceipt.rejected+=checkpoint.rejected||0;
        segmentReceipt.issues=checkpoint.issues||[];
        const windowUsers = factualMemoryTurns(turns.slice(segment.start, segment.end)).filter(t => t.role === 'user');
        for (const candidate of checkpoint.candidates) {
          // Earlier turns resolve references; they must not reintroduce an
          // unrelated old claim as a discovery of this window.
          if (this.sourceCompilation && segment.start > 0 &&
              !candidate.evidence.some((quote: string) => windowUsers.some(turn => turn.content.includes(quote)))) continue;
          if(!claimHasMemoryValue(candidate)){segmentReceipt.rejected++;continue;}
          onStage?.('reconcile','正在核对原话、主体、时间并整理记忆');
          const card={...parseMemoryCardText(candidate.memory),kind:candidate.kind};
          const metadata={...candidate.semantics,source:'dream',...(recoveryJobId?{recoveryJobId}:{}),semanticReviewed:candidate.semantics?.sourceCompilationVerified===true,sessionId,contextTurns:segment.turns,evidence:candidate.evidence,language:'zh-CN',trusted:false,rejectionReason:''};
          try {
            const outcome=await this.reconcileAndWrite(card,metadata);
            this.addOutcome(segmentReceipt,outcome,card,metadata.rejectionReason,metadata);
          } catch(error) {segmentReceipt.failed++;segmentReceipt.reasons.push(error instanceof Error?error.message:String(error));}
        }
        if (!segmentReceipt.failed) this.store.setState(key,JSON.stringify({...checkpoint,completed:true,receipt:memoryWriteReceipt(segmentReceipt)}));
      } catch(error) {segmentReceipt.failed++;segmentReceipt.reasons.push(error instanceof Error?error.message:String(error));}
      receipt.written+=segmentReceipt.written;receipt.existing+=segmentReceipt.existing;receipt.rejected+=segmentReceipt.rejected;receipt.failed+=segmentReceipt.failed;
      receipt.cardIds.push(...segmentReceipt.cardIds);receipt.reasons.push(...segmentReceipt.reasons);(receipt.issues ||= []).push(...(segmentReceipt.issues||[]));
    }
    return memoryWriteReceipt(receipt);
  }

  async list(options: MemoryListOptions = {}): Promise<MemoryView[]> {
    // Offline recovery can display the authoritative ledger without provider credentials.
    const ledger=readLedger(this.store);
    const result = this.memory ? await this.memory.getAll({
      topK: 500,
      filters: { user_id: USER_ID, agent_id: AGENT_ID },
    }).catch(error=>{if(!Object.keys(ledger.records).length)throw error;return {results:[]};}) : { results: [] };
    const dates = readMemoryDates(this.store);
    const items=new Map((result.results||[]).filter(item=>!item.metadata?.consolidationStaged||Boolean(ledger.records[item.id])).map(item=>[item.id,{...item,...memoryListDates(ledger,item.id,item,dates)}]));
    for(const record of Object.values(ledger.records)) {
      if(record.status==='retracted') {items.delete(record.id);continue;}
      const indexed=items.get(record.id);
      items.set(record.id,{...indexed,id:record.id,memory:record.memory,metadata:{...record.metadata,...record},...memoryListDates(ledger,record.id,indexed,dates)});
    }
    const annotated = annotateMemoryIssues(sortMemoriesNewestFirst([...items.values()].map((item) => {
      const card = parseMemoryCardText(item.memory);
      const metadataKind = item.metadata?.kind;
      return {
        id: item.id,
        memory: item.memory,
        ...card,
        ...(ledger.records[item.id]?{record:ledger.records[item.id]}:{}),
        source: String(item.metadata?.source || "conversation"),
        sourceSessionId: item.metadata?.sessionId ? String(item.metadata.sessionId) : undefined,
        evidence: Array.isArray(item.metadata?.evidence)
          ? item.metadata.evidence.filter((value): value is string => typeof value === "string")
          : undefined,
        kind: resolveMemoryKind(card, metadataKind),
        status: item.metadata?.status === "historical" || item.metadata?.status === "superseded" ? "historical" : "current",
        validFrom: item.metadata?.validFrom ? String(item.metadata.validFrom) : undefined,
        validTo: item.metadata?.validTo ? String(item.metadata.validTo) : undefined,
        supersedesId: item.metadata?.supersedesId ? String(item.metadata.supersedesId) : undefined,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      };
    })));
    return sortMemoryList(annotated, options);
  }

  async history(id: string, snapshot?: ReturnType<typeof readLedger>): Promise<MemoryRevision[]> {
    const versions=(snapshot ?? readLedger(this.store)).versions[id]||[];
    const branches=this.store.independentMemoryBranches?.(id)||[];
    let indexed:MemoryRevision[]=[];
    try {
      if (this.memory) {
        indexed=normalizeMemoryHistory(await this.memory.history(id) as Array<Record<string,unknown>>);
      }
    } catch(error) {if(!versions.length&&!branches.length)throw error;}
    return [...indexed,...versions.map((record,index)=>({id:`canonical-${record.version}`,branch:'canonical' as const,canonicalVersion:record.version,action:record.status==='retracted'?'delete' as const:index?'update' as const:'create' as const,at:record.recordedAt,...parseMemoryCardText(record.memory)})),
      ...branches.flatMap(branch=>branch.original.versions.map((record,index)=>{const card=parseMemoryCardText(record.memory);return {id:`source-${branch.sourceStoreId}-${record.version}`,branch:'source' as const,sourceStoreId:branch.sourceStoreId,originalVersion:record.version,action:record.status==='retracted'?'delete' as const:index?'update' as const:'create' as const,at:record.recordedAt,...card,originalTitle:card.title,title:`原电脑历史 · v${record.version} · ${card.title}`};}))];
  }

  private isIndependentImportCandidate(record:MemoryRecord,resumingPlan?:string):boolean {
    return (record.status==='candidate'||record.status==='superseded'&&Boolean(resumingPlan)&&record.metadata.sourceRepairPlan===resumingPlan)
      &&record.metadata.source==='independent-store-import'
      &&Boolean(this.store.independentMemoryBranches?.(record.id).some(branch=>branch.sourceStoreId===record.metadata.sourceStoreId
        &&branch.original.record.id===record.id&&branch.original.record.version===record.metadata.originalVersion));
  }

  async updateCard(id: string, card: MemoryCardText & { kind?: MemoryKind }): Promise<void> {
    if (!this.memory) throw new Error("Mem0 尚未配置");
    if (!isChineseMemoryCard(card)) throw new Error("标题和内容需要是有效的中文长期记忆");
    await this.serializeWrite(() => this.protection.withManualEdit(id, () => this.updateCardLocked(id, card)));
  }

  /** Caller must hold withSyncBarrier; do not enter the writer queue recursively. */
  async updateCardLocked(id: string, card: MemoryCardText & { kind?: MemoryKind }, syncOperationId?: string): Promise<void> {
    this.protection.assertWritable(id);
    if (!this.memory) throw new Error("Mem0 尚未配置");
    if (!isChineseMemoryCard(card)) throw new Error("标题和内容需要是有效的中文长期记忆");
    const current = await this.memory!.get(id);
    if(current?.memory && !readLedger(this.store).records[id]) this.persistRecord(id,current.memory,{...current.metadata,evidenceStatus:"legacy"});
    if (readLedger(this.store).records[id]?.status === "retracted") throw new Error("记忆已删除");
    const canonical = readLedger(this.store).records[id];
    if(canonical?.status==='superseded'&&canonical.metadata.consolidationPlanId)throw new Error('记忆已归档，请查看当前替代关系，旧入口不能覆盖现行记忆');
    const kind = resolveMemoryKind(card, card.kind || current?.metadata?.kind);
    // The authenticated edit form submits the entire card. It is direct user
    // input, unlike an assistant's inferred candidate. Preserve that evidence
    // for the same rule audit; explicit prohibitions still apply.
    const submitted = serializeMemoryCardText(card);
    const input = { source: "manual-edit", evidence: [submitted], contextTurns: [{ role: "user", content: submitted }] };
    if (!await this.allowedByStoredRules({ ...card, kind }, input, "merge")) {
      throw new MemoryRuleRejectionError("当前记忆规则拒绝本次修改，请查看记忆整理日志");
    }
    await this.memory!.update(id, {
      text: serializeMemoryCardText(card),
      metadata: {...current?.metadata,...canonical?.metadata,...input,kind,mutationInputSha256:exactMemoryHash(submitted),writeOutputSha256:exactMemoryHash(submitted),sourceRepairPlan:undefined,sourceRepairExpectedHash:undefined,sourceRepairClaim:undefined,
        ...(canonical?{status:canonical.status==='superseded'?'historical':canonical.status}:{}),
        consolidationFacts:[],consolidationMappingInvalidated:true,userMaintained:true,
        sources:mergeSources(canonical?.sources || (Array.isArray(current?.metadata?.sources) ? current.metadata.sources : []),sourcesFor([submitted],input.contextTurns as DreamTurn[])),
        evidenceStatus:"direct", ...(syncOperationId ? {syncOperationId} : {syncOperationId:undefined})},
    });
    const actual = await this.memory!.get(id);
    if (actual?.id !== id || !actual.memory
      || actual.memory !== serializeMemoryCardText(card)
      || (card.kind && actual.metadata?.kind !== kind)) throw new Error("记忆修改核验失败：未读回匹配的实际内容");
    await this.captureRecord(id);
  }

  async update(id: string, text: string): Promise<void> {
    await this.updateCard(id, parseMemoryCardText(text));
  }

  async delete(id: string): Promise<void> {
    if (!this.memory) throw new Error("Mem0 尚未配置");
    await this.serializeWrite(() => this.protection.withManualEdit(id, () => this.deleteLocked(id)));
  }

  /** Caller must hold withSyncBarrier. Tombstone is durable before projection deletion. */
  async deleteLocked(id: string, syncOperationId?: string): Promise<void> {
    this.protection.assertWritable(id);
    if (!this.memory) throw new Error("Mem0 尚未配置");
    // The ledger is authoritative even when its searchable projection is missing.
    const canonical = readLedger(this.store).records[id];
    const current = await this.memory!.get(id);
    const versions = readLedger(this.store).versions[id] || [];
    const snapshots = [...versions.map(record => ({ memory: record.memory, metadata: record.metadata })),
      ...(canonical ? [{ memory: canonical.memory, metadata: canonical.metadata }] : []), ...(current ? [current] : [])];
    const fingerprints = snapshots.flatMap(record => [record.memory ? createMemoryFingerprint(record.memory) : undefined,
      record.metadata?.fingerprint, record.metadata?.candidateFingerprint,
      ...(Array.isArray(record.metadata?.appliedFingerprints) ? record.metadata.appliedFingerprints : [])]);
    for (const fingerprint of fingerprints) {
      if (typeof fingerprint === "string") { this.markApplied(fingerprint); this.store.setState(`mem0.card.deleted.v1.${fingerprint}`, "deleted"); }
    }
    if (canonical) {
      const ledger = readLedger(this.store);
      appendRecord(ledger, { ...canonical, status: 'retracted', recordedAt: new Date().toISOString(),
        metadata: { ...canonical.metadata, status: 'retracted', ...(syncOperationId ? {syncOperationId} : {syncOperationId:undefined}) } });
      this.consolidationService().commitWithdrawal(canonical,ledger);
    } else if (current?.memory) this.persistRecord(id,current.memory,{...current.metadata,status:'retracted',syncOperationId});
    await this.memory!.delete(id);
  }
}
