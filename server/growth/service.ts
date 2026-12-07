import { createHash, randomUUID } from 'node:crypto';
import type { ConversationStore } from '../store.js';
import { withUsageContext } from '../usage.js';
import { assessGrowth, type GrowthAssessment, type GrowthAssessmentSource } from './assessment.js';
import { projectGrowth } from './projection.js';
import { consumeGrowthRecords } from './response-scope.js';
import type { GrowthRecord, GrowthSource } from './store.js';
import { memoryRelevance } from '../memory/policy.js';

const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex');
const sourceId = (source: GrowthSource) => String(source.turnId);
function modelSource(source: GrowthSource): GrowthAssessmentSource {
  return {
    id: sourceId(source), version: source.version, rootId: source.rootId,
    kind: source.role === 'user' ? 'user_utterance' : 'assistant_utterance',
    role: source.role, content: source.content, valid: true, world: 'real', visibility: 'shared',
  };
}

type SavedEvaluation = {
  inputVersions: string[];
  assessment: GrowthAssessment;
  comparedClaims?: {id:string;content:string;version:string}[];
};

/** The queue is inserted alongside the conversation. Only a completed, validated
 * evaluation may supply first-person context; base persona always comes from its owner. */
export class CompanionGrowth {
  private running?: Promise<void>;
  private stopped = false;
  private readonly startedAt: string;
  private cache?: {revision:string; rows:GrowthRecord[]};
  private retryTimer?: NodeJS.Timeout;

  constructor(
    private readonly store: ConversationStore,
    private readonly persona: () => string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly assess = assessGrowth,
  ) {
    const key = 'memory.growth.started-at.v1';
    this.startedAt = store.getState(key) ?? new Date().toISOString();
    if (!store.getState(key)) store.setState(key, this.startedAt);
  }

  resume(): Promise<void> {
    if (this.stopped || !this.env.DEEPSEEK_API_KEY?.trim()) return Promise.resolve();
    if (!this.running) {
      this.running = this.drain().finally(() => { this.running = undefined; });
    }
    return this.running;
  }

  dispose(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
  }

  private async drain(): Promise<void> {
    while (!this.stopped) {
      const job = this.store.growth.nextPending();
      if (!job) {
        const next = this.store.growth.nextRetryAt();
        if (next !== undefined && !this.retryTimer) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.resume().catch(() => console.warn('成长队列暂未恢复'));
          }, Math.max(10, next - Date.now() + 5));
          this.retryTimer.unref();
        }
        return;
      }
      try {
        await withUsageContext({trigger:'dream', stage:'growth.assessment', sessionId:job.sessionId,
          traceId:randomUUID()}, () => this.process(job.turnId, job.userTurnId));
        this.store.growth.finishPending(job.turnId, 'completed');
      } catch {
        const delay = 30_000;
        this.store.growth.finishPending(job.turnId, 'failed', Date.now() + delay);

      }
    }
  }

  private async process(turnId: number, userTurnId: number): Promise<void> {
    const user = this.store.growth.source(userTurnId);
    const assistant = this.store.growth.source(turnId);
    if (!user || !assistant || assistant.role !== 'assistant' || user.role !== 'user'
        || user.sessionId !== assistant.sessionId || user.rootId !== assistant.rootId) return;

    const base = this.persona();
    const baseVersion = fingerprint(base);
    const sources = [user, assistant];
    const inputVersions = sources.map(source => source.version);
    const key = 'memory.growth.evaluation.v1.' + turnId;
    const raw = this.store.getState(key);
    const saved: SavedEvaluation | undefined = raw ? JSON.parse(raw) : undefined;
    let assessment: GrowthAssessment;
    if (saved && saved.assessment.basePersonaVersion === baseVersion &&
        saved.inputVersions.every((version, i) => version === inputVersions[i])) {
      assessment = saved.assessment;
    } else {
      const claims = this.current(baseVersion).slice(0, 24).map(record => ({
        id: record.id, version: String(record.sequence), content: record.content,
        sourceIds: record.sources.map(sourceId), rootIds: record.roots, world: 'real',
      }));
      assessment = await this.assess({
        mode:'conversation', candidate:{content:assistant.content, sourceIds:[sourceId(assistant)]},
        sources:sources.map(modelSource), claims, basePersona:{version:baseVersion, text:base},
      }, {env:this.env});
      if (this.stopped) throw Error('growth_stopped');
      if (fingerprint(this.persona()) !== baseVersion ||
          sources.some(source => this.store.growth.source(source.turnId)?.version !== source.version)) {
        throw Error('growth_input_changed');
      }
      this.store.setState(key, JSON.stringify({assessment, inputVersions, inputs:sources.map(({turnId,sessionId,role,content,version,delivery})=>({turnId,sessionId,role,content,version,delivery})), comparedClaims:claims.map(({id,content,version})=>({id,content,version}))}));
    }

    const {decisions, ...receipt} = assessment;
    for (const [index, decision] of decisions.entries()) {
      if (decision.decision === 'excluded') continue;
      const supported = sources.filter(source => decision.sourceIds.includes(sourceId(source)));
      // Even when a quote only names the assistant line, its interpretation
      // depends on the user input; correcting either source invalidates it.
      if (!supported.some(source => source.role === 'assistant')) continue;
      this.store.growth.commit({
        idempotencyKey: [turnId, receipt.inputFingerprint, index].join('/'),
        kind: decision.refusal ? 'refusal' : decision.decision,
        content: decision.content, sources, assessment: {receipt, decision},
        supersedes: decision.decision === 'correction' ? decision.previousClaimId : undefined,
      });
    }
  }

  private current(version = fingerprint(this.persona())): GrowthRecord[] {
    return this.history().filter(record=>{
      const receipt = record.assessment.receipt as Partial<GrowthAssessment> | undefined;
      return record.active && receipt?.basePersonaVersion === version;
    }).reverse();
  }

  previous(record: GrowthRecord): GrowthRecord | undefined {
    if (!record.supersedes) return;
    const previous = this.store.growth.get(record.supersedes, {history:true});
    return previous?.sourcesValid ? previous : undefined;
  }

  private bind(records: GrowthRecord[]): void {
    consumeGrowthRecords(records, id => {
      const record = this.store.growth.get(id);
      const receipt = record?.assessment.receipt as Partial<GrowthAssessment> | undefined;
      return receipt?.basePersonaVersion === fingerprint(this.persona()) ? record : undefined;
    });
  }

  private history(): GrowthRecord[] {
    const revision = this.store.memoryBackupRevision();
    if (this.cache?.revision !== revision) {
      this.cache = {revision, rows:this.store.growth.allHistory()};
    }
    return this.cache.rows;
  }

  projection(allowed: (text:string)=>boolean = () => true) {
    return projectGrowth(this.history(), {startedAt:this.startedAt, now:new Date().toISOString(),
      basePersonaVersion:fingerprint(this.persona()), allowed});
  }

  standing(allowed: (text:string)=>boolean = () => true): string[] {
    const projected = this.projection(allowed);
    const records = projected.projectedIds.map(id=>this.store.growth.get(id));
    if (records.some(record=>!record)) return [];
    this.bind(records.filter((record):record is GrowthRecord => !!record));
    return projected.prompt ? projected.prompt.split('\n') : [];
  }

  recall(query: string, limit: number, allowed: (text:string)=>boolean = () => true): GrowthRecord[] {
    const scored = this.current().map(record => ({
      record, score: memoryRelevance(query, record.content),
    }));
    const selected = scored.filter(item => item.score > 0 && allowed(item.record.content))
      .sort((a,b) => b.score-a.score || b.record.sequence-a.record.sequence)
      .slice(0,limit).map(item=>item.record);
    this.bind(selected);
    return selected;
  }
}
