import { memoryWriteReceipt, type MemoryWriteReceipt } from "../shared/memory-write.js";
import type { ConversationStore, StoredTurn } from "./store.js";
import {withUsageContext} from './usage.js';
import {randomUUID} from 'node:crypto';

export type Dreamer = {
  runMemoryConsolidation?: (options?: {maxGroups?:number;maxRecords?:number;retryFailed?:boolean}) => Promise<{state:string;pendingRecords:number;errorRecords:number;heldRecords:number;deepReviewedRecords?:number;eligibleRecords?:number}|undefined>;
  dreamSessionReceipt?: (sessionId: string, turns: StoredTurn[], onStage?: (stage: "recall" | "extract" | "reconcile", detail: string) => void) => Promise<MemoryWriteReceipt>;
  dreamSession(
    sessionId: string,
    turns: StoredTurn[],
    onStage?: (stage: "recall" | "extract" | "reconcile", detail: string) => void,
  ): Promise<number>;
};

export class DreamCoordinator {
  private running?: Promise<void>;
  private consolidationRequested = false;
  private disposed = false;
  private lastDreamSessionId?: string;
  private readonly heldSessions = new Map<string, number>();

  constructor(
    private readonly store: ConversationStore,
    private readonly dreamer: Dreamer,
  ) {}

  async endAndDream(sessionId: string, reason: "manual" | "silence"): Promise<void> {
    const previousStatus = this.store.getSession(sessionId)?.dreamStatus;
    this.store.endSession(sessionId, reason);
    if (this.store.getSession(sessionId)?.dreamStatus === "pending" &&
      previousStatus !== "pending" && previousStatus !== "processing" && previousStatus !== "completed") {
      this.store.appendDreamEvent(sessionId, "queued", "通话已结束，等待整理长期记忆");
    }
    this.start();
  }

  holdSession(sessionId: string): () => void {
    this.heldSessions.set(sessionId, (this.heldSessions.get(sessionId) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.heldSessions.get(sessionId) || 1) - 1;
      if (next > 0) this.heldSessions.set(sessionId, next);
      else this.heldSessions.delete(sessionId);
      this.start();
    };
  }

  resumePending(): void {
    this.start();
  }

  /** Explicit operator recovery; startup and new calls never take this path. */
  retryFailedDreams(): void {this.store.requeueFailedDreams();this.start();}

  requestConsolidation(): void {this.consolidationRequested=true;this.start();}
  dispose(): void {this.disposed=true;this.consolidationRequested=false;}

  async waitForIdle(): Promise<void> {
    while (this.running) await this.running;
  }

  private start(): void {
    if(this.disposed)return;
    // Failed historical tasks require an explicit recovery action.
    if (this.running) return;
    this.running = this.processPending().finally(() => {
      this.running = undefined;
      const next = this.store.nextPendingDreamSession();
      if (next && !this.heldSessions.has(next.sessionId)) this.start();
    });
  }

  private async processPending(): Promise<void> {
    while (true) {
      const session = this.store.nextPendingDreamSession();
      if (!session) {if(this.consolidationRequested){this.consolidationRequested=false;await this.maintainLibrary();}return;}
      if (this.heldSessions.has(session.sessionId)) return;
      if (!this.store.claimDream(session.sessionId)) continue;
      try {
        const turns = this.store.listSessionTurns(session.sessionId);
        const memoryResult = await withUsageContext({trigger:'dream',stage:'memory.dream',sessionId:session.sessionId,responseId:undefined,traceId:randomUUID(),jobId:session.sessionId},()=>(this.dreamer.dreamSessionReceipt?.bind(this.dreamer) || this.dreamer.dreamSession.bind(this.dreamer))(
          session.sessionId,
          turns,
          (stage, detail) => this.store.appendDreamEvent(session.sessionId, stage, detail),
        ));
        if (typeof memoryResult !== "number" && memoryResult.failed) {
          this.store.failDream(session.sessionId, memoryResult.reasons.join("；"), memoryResult);
          continue;
        }
        this.store.completeDream(session.sessionId, typeof memoryResult === "number" ? memoryResult : memoryResult.written, typeof memoryResult === "number" ? undefined : memoryResult);
        this.lastDreamSessionId=session.sessionId;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.store.failDream(session.sessionId, message, memoryWriteReceipt({ failed: 1, reasons: [message] }));
        console.warn(`会话 ${session.sessionId} 入梦失败：${message}`);
      }
    }
  }

  private async maintainLibrary(): Promise<void> {
    if(this.disposed||!this.dreamer.runMemoryConsolidation)return;
    try{
      const status=await withUsageContext({trigger:'consolidation',stage:'memory.consolidation',sessionId:undefined,responseId:undefined,traceId:randomUUID(),jobId:randomUUID()},()=>this.dreamer.runMemoryConsolidation!({maxGroups:4,maxRecords:24,retryFailed:true}));
      if(!status||this.disposed)return;
      if(this.lastDreamSessionId)this.store.appendDreamEvent(this.lastDreamSessionId,'completed',
        `本次对话已整理；全库来源复核 ${status.deepReviewedRecords||0}/${status.eligibleRecords||0}，待处理 ${status.pendingRecords}，待确认 ${status.heldRecords}，失败 ${status.errorRecords}${status.state==='completed'?'；本轮全库整理完成':'；全库整理尚未完成'}`);

    }catch(error){console.warn(`全库记忆整理暂未完成：${error instanceof Error?error.message:String(error)}`);}
  }
}
