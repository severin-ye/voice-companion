import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as coordinatorModule from "../server/explicit-memory.js";
import { ConversationStore } from "../server/store.js";
import { SumoerMemory, type ExplicitMemoryResult } from "../server/memory.js";
import {memoryWriteReceipt} from '../shared/memory-write.js';
import type {DreamTurn} from '../server/memory/dream-evidence.js';

describe("explicit memory background coordinator", () => {
  it('durably queues a contextual preference update with the original request and no duplicate',async()=>{
    const root=mkdtempSync(join(tmpdir(),'sumoer-contextual-'));const store=new ConversationStore(join(root,'conversation.db'));
    try{
      const userText='现在换成绿色；请更新，但没执行成功就别说已经改好了。';
      store.appendTurn('s','user','以前我说过喜欢红色文件夹。');store.appendTurn('s','user',userText);
      const prepareMemoryTurn=vi.fn(async()=>({receipt:memoryWriteReceipt({written:1})}));
      const coordinator=new coordinatorModule.ExplicitMemoryCoordinator(store,{prepareMemoryTurn,rememberExplicitInstruction:vi.fn()});
      expect(coordinator.enqueue('r','s',userText)).toBe(true);
      expect(store.getMemoryInstructionJob('r')).toMatchObject({status:'pending',userText});
      expect(coordinator.enqueue('r','s',userText)).toBe(false);
      expect(coordinator.enqueue('q','s','现在换成绿色；请更新，然后搜索邮局。')).toBe(false);
      expect(coordinator.enqueue('q2','s','今天几点？')).toBe(false);
      await Promise.resolve();await coordinator.waitForIdle();
      expect(prepareMemoryTurn).toHaveBeenCalledOnce();expect(store.getMemoryInstructionJob('r')?.receipt?.written).toBe(1);
    }finally{store.close();rmSync(root,{recursive:true,force:true});}
  });
  it('shares foreground preparation and preserves source identity and playback metadata',async()=>{
    const root=mkdtempSync(join(tmpdir(),'sumoer-coordinate-source-'));const store=new ConversationStore(join(root,'conversation.db'));
    try{
      store.appendTurn('s','assistant','以后请先说结论，再解释理由。');store.appendTurn('s','user','请记住这个表达要求。');
      const turns=store.listSessionTurns('s');const ensureTurnMemory=vi.fn();const prepareMemoryTurn=vi.fn(async(_input:{sessionId:string;responseId:string;userText:string;turns?:DreamTurn[]})=>({receipt:memoryWriteReceipt({written:1,cardIds:['synthetic']})}));
      const coordinator=new coordinatorModule.ExplicitMemoryCoordinator(store,{prepareMemoryTurn,ensureTurnMemory,rememberExplicitInstruction:vi.fn()});
      expect(coordinator.enqueue('q','s','你记住没有呀？')).toBe(false);
      coordinator.enqueue('save','s','请记住这个表达要求。');await Promise.resolve();await coordinator.waitForIdle();
      expect(prepareMemoryTurn).toHaveBeenCalledOnce();expect(prepareMemoryTurn.mock.calls[0]?.[0]).toMatchObject({turns});expect(ensureTurnMemory).not.toHaveBeenCalled();expect(store.getMemoryInstructionJob('save')?.status).toBe('completed');
    }finally{store.close();rmSync(root,{recursive:true,force:true});}
  });
  it("persists unavailable work as failed and retries once configuration is restored", async () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-explicit-retry-"));
    let store = new ConversationStore(join(root, "conversation.db"));
    try {
      const unavailable = new SumoerMemory(store, "unused-seed.txt", {});
      const coordinator = new coordinatorModule.ExplicitMemoryCoordinator(store, unavailable);
      coordinator.enqueue("retry-1", "session-1", "请记住，我喜欢安静陪伴。");
      await Promise.resolve();
      await coordinator.waitForIdle();
      expect(store.getMemoryInstructionJob("retry-1")).toMatchObject({ status: "failed" });
      store.close();
      store = new ConversationStore(join(root, "conversation.db"));
      const writer = { rememberExplicitInstruction: vi.fn(async (): Promise<ExplicitMemoryResult> => ({ status: "written", count: 1 })) };
      const resumed = new coordinatorModule.ExplicitMemoryCoordinator(store, writer);
      resumed.resumePending();
      await Promise.resolve();
      await resumed.waitForIdle();
      expect(store.getMemoryInstructionJob("retry-1")?.status).toBe("completed");
      expect(writer.rememberExplicitInstruction).toHaveBeenCalledExactlyOnceWith("请记住，我喜欢安静陪伴。", "session-1");
      expect(resumed.enqueue("retry-1", "session-1", "请记住，我喜欢安静陪伴。")).toBe(false);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("persists the job before returning and completes it asynchronously", async () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-explicit-memory-"));
    const store = new ConversationStore(join(root, "conversation.db"));
    let release!: () => void;
    const rememberExplicitInstruction = vi.fn(() => new Promise<ExplicitMemoryResult>((resolve) => {
      release = () => resolve({ status: "written", count: 1 });
    }));
    const Coordinator = (coordinatorModule as any).ExplicitMemoryCoordinator;
    expect(Coordinator).toBeTypeOf("function");
    if (!Coordinator) return;
    const coordinator = new Coordinator(store, { rememberExplicitInstruction });

    try {
      coordinator.enqueue("response-1", "session-1", "请记住，我以后更喜欢控制型卡组。 ");
      expect(store.getMemoryInstructionJob("response-1")).toMatchObject({
        status: "pending",
        userText: "请记住，我以后更喜欢控制型卡组。",
      });

      await vi.waitFor(() => expect(rememberExplicitInstruction).toHaveBeenCalledOnce());
      expect(store.getMemoryInstructionJob("response-1")?.status).toBe("processing");
      release();
      await coordinator.waitForIdle();
      expect(store.getMemoryInstructionJob("response-1")?.status).toBe("completed");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
