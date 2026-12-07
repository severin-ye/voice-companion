import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationStore } from "../server/store.js";
import { DreamCoordinator } from "../server/dream.js";

const stores: Array<{ directory: string; store: ConversationStore }> = [];

function createStore(): ConversationStore {
  const directory = mkdtempSync(join(tmpdir(), "sumoer-session-memory-"));
  const store = new ConversationStore(join(directory, "conversations.db"));
  stores.push({ directory, store });
  return store;
}

function appendRound(store: ConversationStore, sessionId: string, index: number): void {
  store.appendTurn(sessionId, "user", `问题 ${index}`);
  store.appendTurn(sessionId, "assistant", `回答 ${index}`);
}

afterEach(() => {
  while (stores.length) {
    const entry = stores.pop()!;
    entry.store.close();
    rmSync(entry.directory, { recursive: true, force: true });
  }
});

describe("short-term conversation context", () => {
  it("reads the most recent persisted call end as UTC, including calls without messages", () => {
    const store = createStore();
    expect(store.getLastSessionEndedAt()).toBeUndefined();
    store.appendTurn("still-open", "user", "未挂断");
    expect(store.getLastSessionEndedAt()).toBeUndefined();
    const before = Math.floor(Date.now() / 1000) * 1000;
    store.endSession("silent-call", "manual");
    const endedAt = store.getLastSessionEndedAt()!;
    expect(endedAt).toMatch(/Z$/);
    expect(Date.parse(endedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(endedAt)).toBeLessThanOrEqual(Date.now());
    store.endSession("silent-call", "manual");
    expect(store.getLastSessionEndedAt()).toBe(endedAt);
  });

  it("persists optional structured assistant segments without changing visible content", () => {
    const store = createStore();
    const segments = [
      { kind: "action" as const, text: "靠近用户" },
      { kind: "voice" as const, text: "声音放轻" },
      { kind: "speech" as const, text: "在呢。" },
    ];
    store.appendTurn("s-segments", "assistant", "（靠近用户）（声音放轻）在呢。", segments);

    expect(store.listSessionTurns("s-segments")[0]).toMatchObject({
      content: "（靠近用户）（声音放轻）在呢。",
      segments,
    });
  });

  it("persists interrupted voice playback state beside the spoken prefix", () => {
    const store = createStore();
    store.appendTurn("s-interrupted", "assistant", "今天天气", undefined, {
      interrupted: true,
      incomplete: true,
      spokenPrefix: "今天天气",
    });

    expect(store.listContextTurns("s-interrupted")[0]).toMatchObject({
      content: "今天天气",
      playback: {
        interrupted: true,
        incomplete: true,
        spokenPrefix: "今天天气",
      },
    });
  });

  it("keeps the latest 50 completed rounds across earlier hung-up sessions", () => {
    const store = createStore();
    for (let session = 1; session <= 11; session += 1) {
      for (let round = 1; round <= 5; round += 1) {
        appendRound(store, `session-${session}`, session * 100 + round);
      }
      store.endSession(`session-${session}`, "manual");
    }

    const context = store.listContextTurns("new-session", 50);

    expect(context).toHaveLength(100);
    expect(context[0].content).toBe("问题 201");
    expect(context.at(-1)?.content).toBe("回答 1105");
  });

  it("keeps an uninterrupted current call in full even when it exceeds 50 rounds", () => {
    const store = createStore();
    for (let round = 1; round <= 12; round += 1) appendRound(store, "older", round);
    store.endSession("older", "manual");
    for (let round = 1; round <= 63; round += 1) appendRound(store, "current", round);

    const context = store.listContextTurns("current", 50);

    expect(context).toHaveLength(126);
    expect(new Set(context.map((turn) => turn.sessionId))).toEqual(new Set(["current"]));
    expect(context[0].content).toBe("问题 1");
  });
});

describe("dream processing", () => {
  it("keeps a retried end marker idempotent while queued and after completion", async () => {
    const store=createStore(); appendRound(store,"retry-mobile-end",1);
    const dreamSession=vi.fn(async () => 0);
    const coordinator=new DreamCoordinator(store,{dreamSession});
    const release=coordinator.holdSession("retry-mobile-end");
    await coordinator.endAndDream("retry-mobile-end","manual");
    await coordinator.endAndDream("retry-mobile-end","manual");
    expect(store.listDreamEvents("retry-mobile-end").filter(event=>event.stage==="queued")).toHaveLength(1);
    release(); await coordinator.waitForIdle();
    await coordinator.endAndDream("retry-mobile-end","manual"); await coordinator.waitForIdle();
    expect(dreamSession).toHaveBeenCalledOnce();
    expect(store.listDreamEvents("retry-mobile-end").filter(event=>event.stage==="queued")).toHaveLength(1);
  });
  it("keeps an auditable timeline from queued work through completed dreaming", async () => {
    const store = createStore();
    appendRound(store, "call-timeline", 1);
    const dreamSession = vi.fn(async (_sessionId, _turns, onStage) => {
      onStage("recall", "正在查找相关旧记忆");
      onStage("extract", "正在复盘整段通话");
      onStage("reconcile", "正在比较新旧记忆");
      return 1;
    });
    const coordinator = new DreamCoordinator(store, { dreamSession });

    await coordinator.endAndDream("call-timeline", "manual");
    await coordinator.waitForIdle();

    expect(store.listDreamActivity(10)[0]).toMatchObject({
      sessionId: "call-timeline",
      dreamStatus: "completed",
      currentStage: "completed",
      memoryCount: 1,
    });
    expect(store.listDreamEvents("call-timeline").map((event) => event.stage)).toEqual([
      "queued",
      "reviewing",
      "recall",
      "extract",
      "reconcile",
      "completed",
    ]);
  });

  it("marks a session complete only after its full transcript was processed", async () => {
    const store = createStore();
    appendRound(store, "call-1", 1);
    appendRound(store, "call-1", 2);
    const dreamSession = vi.fn().mockResolvedValue(1);
    const coordinator = new DreamCoordinator(store, { dreamSession });

    await coordinator.endAndDream("call-1", "manual");
    await coordinator.waitForIdle();

    expect(dreamSession).toHaveBeenCalledTimes(1);
    expect(dreamSession.mock.calls[0][0]).toBe("call-1");
    expect(dreamSession.mock.calls[0][1]).toHaveLength(4);
    expect(store.getSession("call-1")).toMatchObject({
      dreamStatus: "completed",
      memoryCount: 1,
      endReason: "manual",
    });
  });

  it("does not process an already completed session twice", async () => {
    const store = createStore();
    appendRound(store, "call-1", 1);
    const dreamSession = vi.fn().mockResolvedValue(0);
    const coordinator = new DreamCoordinator(store, { dreamSession });

    await coordinator.endAndDream("call-1", "silence");
    await coordinator.waitForIdle();
    await coordinator.endAndDream("call-1", "manual");
    await coordinator.waitForIdle();

    expect(dreamSession).toHaveBeenCalledTimes(1);
    expect(store.getSession("call-1")?.dreamStatus).toBe("completed");
  });

  it("leaves failed work retryable instead of falsely marking it complete", async () => {
    const store = createStore();
    appendRound(store, "call-1", 1);
    const dreamSession = vi
      .fn()
      .mockRejectedValueOnce(new Error("embedding unavailable"))
      .mockResolvedValueOnce(0)
      .mockResolvedValue(2);
    const coordinator = new DreamCoordinator(store, { dreamSession });

    await coordinator.endAndDream("call-1", "manual");
    await coordinator.waitForIdle();
    expect(store.getSession("call-1")?.dreamStatus).toBe("failed");

    appendRound(store, "call-2", 2);
    await coordinator.endAndDream("call-2", "manual");
    await coordinator.waitForIdle();
    expect(dreamSession).toHaveBeenCalledTimes(2);
    expect(store.getSession("call-1")?.dreamStatus).toBe("failed");
    coordinator.retryFailedDreams();
    await coordinator.waitForIdle();
    expect(dreamSession).toHaveBeenCalledTimes(3);
    expect(store.getSession("call-1")).toMatchObject({
      dreamStatus: "completed",
      memoryCount: 2,
    });
  });

  it("waits for an in-flight final reply before dreaming the ended call", async () => {
    const store = createStore();
    appendRound(store, "call-1", 1);
    const dreamSession = vi.fn().mockResolvedValue(0);
    const coordinator = new DreamCoordinator(store, { dreamSession });
    const release = coordinator.holdSession("call-1");

    await coordinator.endAndDream("call-1", "manual");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(dreamSession).not.toHaveBeenCalled();

    store.appendTurn("call-1", "user", "挂断前最后一句");
    store.appendTurn("call-1", "assistant", "挂断前最后一答");
    release();
    await coordinator.waitForIdle();

    expect(dreamSession).toHaveBeenCalledTimes(1);
    expect(dreamSession.mock.calls[0][1].at(-1)?.content).toBe("挂断前最后一答");
  });
});
it("persists separate existing and rejected dream counts without pretending they are new writes", async()=>{
 const store=createStore();appendRound(store,"receipt-dream",1);
 const receipt={status:"existing" as const,written:0,existing:2,rejected:1,failed:0,cardIds:["existing-id"],reasons:["禁止记录某项"]};
 const coordinator=new DreamCoordinator(store,{dreamSession:vi.fn(async()=>99),dreamSessionReceipt:vi.fn(async()=>receipt)});
 await coordinator.endAndDream("receipt-dream","manual");await coordinator.waitForIdle();
 expect(store.getSession("receipt-dream")).toMatchObject({dreamStatus:"completed",memoryCount:0,memoryReceipt:receipt});
 expect(store.listDreamEvents("receipt-dream").at(-1)?.detail).toContain("已有记录 2 条，审核拒绝 1 条");
 expect(store.listDreamEvents("receipt-dream").at(-1)?.detail).not.toContain("没有值得");
});
it("does not mark a partly failed memory pass as completed and preserves its receipt",async()=>{
 const store=createStore();appendRound(store,"partial-dream",1);
 const receipt={status:"failed" as const,written:1,existing:0,rejected:0,failed:1,cardIds:["saved-id"],reasons:["disk full"]};
 const coordinator=new DreamCoordinator(store,{dreamSession:vi.fn(async()=>99),dreamSessionReceipt:vi.fn(async()=>receipt)});
 await coordinator.endAndDream("partial-dream","manual");await coordinator.waitForIdle();
 expect(store.getSession("partial-dream")).toMatchObject({dreamStatus:"failed",memoryReceipt:receipt});
 expect(store.listDreamEvents("partial-dream").at(-1)?.stage).toBe("failed");
});
it("leaves old numeric dream results unclassified and preserves them across reopening",()=>{
 const directory=mkdtempSync(join(tmpdir(),"sumoer-legacy-receipt-"));let store=new ConversationStore(join(directory,"conversation.db"));
 try{appendRound(store,"old-dream",1);store.endSession("old-dream","manual");store.claimDream("old-dream");store.completeDream("old-dream",0);store.close();store=new ConversationStore(join(directory,"conversation.db"));
 expect(store.getSession("old-dream")).toMatchObject({dreamStatus:"completed",memoryCount:0});expect(store.getSession("old-dream")?.memoryReceipt).toBeUndefined();
 expect(store.listDreamEvents("old-dream").at(-1)?.detail).toContain("旧任务未记录细分原因");expect(store.listSessionTurns("old-dream")).toHaveLength(2);
 }finally{store.close();rmSync(directory,{recursive:true,force:true});}
});
