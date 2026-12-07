import { resolveContextualPreferenceCorrection, type MemoryWriteReceipt } from "../shared/memory-write.js";
import { isExplicitMemoryRequest } from "./memory/rules.js";
import type { ExplicitMemoryResult } from "./memory/types.js";
import type { ConversationStore } from "./store.js";
import type { DreamTurn } from "./memory/dream-evidence.js";

export type ExplicitMemoryWriter = {
  ensureTurnMemory?: (input: { sessionId: string; responseId: string; userText: string; turns?: DreamTurn[] }) => Promise<MemoryWriteReceipt>;
  prepareMemoryTurn?: (input: { sessionId: string; responseId: string; userText: string; turns?: DreamTurn[] }) => Promise<{receipt?:MemoryWriteReceipt}>;
  rememberExplicitInstruction(userText: string, sessionId: string): Promise<ExplicitMemoryResult>;
};

export class ExplicitMemoryCoordinator {
  private running?: Promise<void>;
  private startScheduled = false;

  constructor(
    private readonly store: ConversationStore,
    private readonly writer: ExplicitMemoryWriter,
  ) {}

  enqueue(responseId: string, sessionId: string, userText: string): boolean {
    if (!isExplicitMemoryRequest(userText) && !resolveContextualPreferenceCorrection(userText,this.store.listSessionTurns(sessionId))) return false;
    const queued = this.store.enqueueMemoryInstruction(responseId, sessionId, userText);
    if (queued) this.schedule();
    return queued;
  }

  resumePending(): void {
    this.store.requeueFailedMemoryInstructions();
    this.schedule();
  }

  async waitForIdle(): Promise<void> {
    while (this.running) await this.running;
  }

  private schedule(): void {
    if (this.startScheduled || this.running) return;
    this.startScheduled = true;
    queueMicrotask(() => {
      this.startScheduled = false;
      this.start();
    });
  }

  private start(): void {
    if (this.running) return;
    this.running = this.processPending().finally(() => {
      this.running = undefined;
      if (this.store.nextPendingMemoryInstruction()) this.schedule();
    });
  }

  private async processPending(): Promise<void> {
    while (true) {
      const job = this.store.nextPendingMemoryInstruction();
      if (!job) return;
      if (!this.store.claimMemoryInstruction(job.responseId)) continue;
      try {
        const turns:DreamTurn[]=this.store.listSessionTurns(job.sessionId);
        if(!turns.some(t=>t.role==='user'&&t.content===job.userText))turns.push({role:'user',content:job.userText,sessionId:job.sessionId});
        const input={sessionId:job.sessionId,responseId:job.responseId,userText:job.userText,turns};
        // Share the foreground preparation (including clarification), never race
        // a raw ensure against a different preparation for the same response.
        const prepared=this.writer.prepareMemoryTurn?await this.writer.prepareMemoryTurn(input):undefined;
        const receipt = prepared?.receipt || (this.writer.ensureTurnMemory ? await this.writer.ensureTurnMemory(input) : undefined);
        if (receipt?.failed) {
          this.store.failMemoryInstruction(job.responseId, receipt.reasons.join("；"), receipt);
          continue;
        }
        const result = receipt ? { status: receipt.status === "failed" ? "unavailable" : "written", count: receipt.written, receipt } : await this.writer.rememberExplicitInstruction(job.userText, job.sessionId);
        if (result.status === "unavailable") throw new Error("Mem0 尚未配置，明确记忆任务会在配置恢复后重试");
        this.store.completeMemoryInstruction(job.responseId, result.receipt);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.store.failMemoryInstruction(job.responseId, message);
        console.warn(`明确记忆指令 ${job.responseId} 处理失败：${message}`);
      }
    }
  }
}
