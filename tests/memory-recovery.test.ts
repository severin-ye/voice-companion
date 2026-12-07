import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Memory } from "mem0ai/oss";
import { afterEach, expect, it, vi } from "vitest";
import { SumoerMemory, createMemoryFingerprint, serializeMemoryCardText } from "../server/memory.js";
import { ConversationStore, EditablePersonaStore } from "../server/store.js";
import { conversationHistory } from "../server/conversation-context.js";
import { memoryWriteReceipt } from "../shared/memory-write.js";
import { sourcesFor } from "../server/memory/evidence.js";

function seedReviewed(t: ReturnType<typeof setup>, id: string, quote: string) {
  const old = t.all().find(card => card.id === id)!;
  const contextTurns = [{ id: 100, role: 'user' as const, content: quote }];
  (t.service() as any).persistRecord(id, old.memory, { ...old.metadata, evidenceStatus: 'direct',
    evidence: [quote], contextTurns, sources: sourcesFor([quote], contextTurns), semanticReviewed: true });
}

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const card = { title: "历史兴趣", content: "用户喜欢研究北宋历史。", kind: "preference" as const };
const text = serializeMemoryCardText(card);
const fingerprint = createMemoryFingerprint(text);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "sumoer-memory-recovery-"));
  const db = new DatabaseSync(join(dir, "cards.db"));
  db.exec("CREATE TABLE cards (id TEXT PRIMARY KEY, memory TEXT, metadata TEXT)");
  let store = new ConversationStore(join(dir, "conversation.db"));
  const all = () => db.prepare("SELECT * FROM cards").all().map((r) => ({
    id: String(r.id), memory: String(r.memory), metadata: JSON.parse(String(r.metadata)),
  }));
  const backend = {
    getAll: vi.fn(async ({ filters }: any) => ({ results: all().filter((r) =>
      (!filters.fingerprint || r.metadata.fingerprint === filters.fingerprint)
      && (!filters.candidateFingerprint || r.metadata.candidateFingerprint === filters.candidateFingerprint)) })),
    get: vi.fn(async (id: string) => all().find((r) => r.id === id) || null),
    search: vi.fn(async () => ({ results: all() })),
    add: vi.fn(async (memory: string, { metadata }: any) => {
      db.prepare("INSERT INTO cards VALUES (?, ?, ?)").run(String(all().length + 1), memory, JSON.stringify(metadata));
      return { results: [] };
    }),
    update: vi.fn(async (id: string, change: any) => {
      const old = all().find((r) => r.id === id);
      if (!old) throw Error("missing card");
      db.prepare("UPDATE cards SET memory = ?, metadata = ? WHERE id = ?")
        .run(change.text || old.memory, JSON.stringify({ ...old.metadata, ...change.metadata }), id);
    }),
    delete: vi.fn(async (id: string) => { db.prepare("DELETE FROM cards WHERE id = ?").run(id); }),
  };
  const complete = vi.fn(async (_input?: any) => ({ provider: "mimo" as const, text: JSON.stringify([card]) }));
  const service = () => new SumoerMemory(store, "unused", {}, { sourceCompilation:false,memory: backend as unknown as Memory, completeChat: (input:any) => input.system.startsWith("你是记忆候选") ? Promise.resolve({provider:"deepseek",text:JSON.stringify({allow:true,reason:"恢复测试固定语义允许"})}) : complete(input) });
  cleanup.push(() => { store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, all, backend, complete, service, get store() { return store; }, restart() {
    store.close(); store = new ConversationStore(join(dir, "conversation.db")); return service();
  } };
}

it.each([false, true])("recovers a legacy claim across restart, backend committed=%s", async (committed) => {
  const t = setup();
  t.store.claimState(`mem0.card.fingerprint.${fingerprint}`, fingerprint);
  if (committed) await t.backend.add(text, { metadata: { ...card, fingerprint } });
  const service = t.restart();
  await service.rememberExplicitInstruction("请记住，我喜欢研究北宋历史。", "s1");
  expect(t.all()).toHaveLength(1);
  expect(t.all()[0].memory).toBe(text);
});

it.each(["add", "update"] as const)("recovers backend %s success before the SQLite completion receipt", async (operation) => {
  const t = setup();
  if (operation === "update") {
    await t.backend.add("## 历史兴趣\n\n用户喜欢研究五代历史。", { metadata: { kind: "preference", source: "dream", evidence: ["我喜欢研究五代历史。"] } });
    seedReviewed(t, '1', '我喜欢研究五代历史。');
    t.complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([card]) })
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({ action: "merge", targetId: "1", ...card, reason: "补充兴趣" }) });
  }
  const original = t.backend[operation].getMockImplementation()!;
  t.backend[operation].mockImplementationOnce(async (...args: any[]) => {
    await (original as any)(...args); throw Error("process exited after durable write");
  });
  await expect(t.service().rememberExplicitInstruction("请记住，我喜欢研究北宋历史。", "s1")).rejects.toThrow("process exited");
  await t.restart().rememberExplicitInstruction("请记住，我喜欢研究北宋历史。", "s1");
  expect(t.all()).toHaveLength(1);
  if (operation === 'update') expect(t.backend.update.mock.calls.filter(([, change]) => change.text)).toHaveLength(1);
  else expect(t.backend.add).toHaveBeenCalledTimes(1);
  if (operation === "update") expect(t.all()[0].metadata).toMatchObject({ source: "explicit-conversation", evidence: ["我喜欢研究五代历史。", "请记住，我喜欢研究北宋历史。"] });
});

it("serializes overlapping candidates and manual edits without poisoning the queue after failure", async () => {
  const t = setup(); const service = t.service();
  await Promise.all([service.importNaturalLanguage("我喜欢研究北宋历史。"), service.importNaturalLanguage("我喜欢研究北宋历史。")]);
  expect(t.all()).toHaveLength(1);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const original = t.backend.update.getMockImplementation()!;
  t.backend.update.mockImplementationOnce(async (...args) => { entered(); await held; return original(...args); });
  const edit = service.updateCard("1", { title: "历史兴趣", content: "用户更喜欢研究五代历史。" });
  await started;
  const remove = service.delete("1");
  expect(t.backend.delete).not.toHaveBeenCalled();
  release(); await Promise.all([edit, remove]);
  await expect(service.updateCard("1", card)).rejects.toThrow("记忆已删除");
  await service.delete("1");
  await t.restart().rememberExplicitInstruction("请记住，我喜欢研究北宋历史。", "s1");
  expect(t.all()).toHaveLength(0); // a completed/deleted card must not be resurrected by a job retry
});

it("finishes the pending archive after a superseding card was saved but its acknowledgement was lost", async () => {
  const t = setup();
  await t.backend.add("## 历史兴趣\n\n用户过去只研究五代历史。", { metadata: { kind: "preference", source: "dream", status: "current" } });
  seedReviewed(t, '1', '我过去只研究五代历史。');
  t.complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([card]) })
    .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({ action: "supersede", targetId: "1", ...card,
      content: "用户现在主要研究北宋历史。", reason: "明确更新当前兴趣" }) });
  const original = t.backend.add.getMockImplementation()!;
  t.backend.add.mockImplementationOnce(async (...args) => { await original(...args); throw Error("lost acknowledgement"); });
  await expect(t.service().rememberExplicitInstruction("请记住，我现在研究北宋历史。", "s1")).rejects.toThrow("lost acknowledgement");
  await t.restart().rememberExplicitInstruction("请记住，我现在研究北宋历史。", "s1");
  expect(t.all()).toHaveLength(2);
  expect(t.all()[0].metadata).toMatchObject({ source: "dream", status: "historical" });
  expect(t.all()[1].metadata.status).toBe("current");
});

it("keeps a manual deletion even when the previous add lost its completion receipt", async () => {
  const t = setup();
  const original = t.backend.add.getMockImplementation()!;
  t.backend.add.mockImplementationOnce(async (...args) => { await original(...args); throw Error("lost acknowledgement"); });
  await expect(t.service().rememberExplicitInstruction("请记住我的历史兴趣。", "s1")).rejects.toThrow("lost acknowledgement");
  const service = t.restart();
  await service.delete("1");
  await service.rememberExplicitInstruction("请记住我的历史兴趣。", "s1");
  expect(t.all()).toHaveLength(0);
});

it("retries malformed explicit extraction instead of completing it as an empty result", async () => {
  const t = setup();
  t.complete.mockResolvedValueOnce({ provider: "mimo", text: "暂时无法输出" });
  await expect(t.service().rememberExplicitInstruction("请记住我的历史兴趣。", "s1")).rejects.toThrow("JSON 数组");
  expect(t.all()).toHaveLength(0);
  await t.restart().rememberExplicitInstruction("请记住我的历史兴趣。", "s1");
  expect(t.all()).toHaveLength(1);
});

it("restores the user persona backup after exiting between the two renames", () => {
  const t = setup(); const seed = join(t.dir, "seed.md"); const editable = join(t.dir, "persona.md");
  writeFileSync(seed, "默认人设"); writeFileSync(`${editable}.bak`, "用户修改的人设");
  expect(new EditablePersonaStore(seed, editable).read()).toBe("用户修改的人设");
});
it("reuses the durable turn receipt after a real SQLite restart without extracting or writing twice",async()=>{
 const t=setup();const input={sessionId:"receipt-session",responseId:"durable-turn",userText:"请记住，我喜欢研究北宋历史。"};
 t.complete.mockResolvedValue({provider:"mimo",text:JSON.stringify([{kind:"preference",memory:card.content,evidence:[input.userText],confidence:"high"}])});
 const first=await t.service().ensureTurnMemory(input);expect(first).toMatchObject({status:"written",written:1});
 const second=await t.restart().ensureTurnMemory(input);expect(second).toEqual(first);expect(t.backend.add).toHaveBeenCalledOnce();expect(t.complete).toHaveBeenCalledOnce();
 expect(t.store.getState("mem0.turn-write.v1.durable-turn")).toBeTruthy();
});
it("persists failed ordinary turn recovery limits across real SQLite restart",async()=>{
 const t=setup();t.backend.add.mockRejectedValue(Error("storage unavailable"));
 t.complete.mockResolvedValue({provider:"mimo",text:JSON.stringify([{kind:"preference",memory:"用户喜欢研究北宋历史。",evidence:["我喜欢研究北宋历史。"],confidence:"high"}])});
 const input={sessionId:"ordinary",responseId:"ordinary-failed",userText:"我喜欢研究北宋历史。"};
 expect((await t.service().ensureTurnMemory(input)).status).toBe("failed");
 const restarted=t.restart();await restarted.resumePendingTurnMemories();
 expect((await restarted.ensureTurnMemory(input)).status).toBe("failed");expect(t.backend.add).toHaveBeenCalledTimes(2);
 const next=t.restart();await next.resumePendingTurnMemories();expect((await next.ensureTurnMemory(input)).status).toBe("failed");expect(t.backend.add).toHaveBeenCalledTimes(2);
 expect(JSON.parse(t.store.getState("mem0.turn-write.v1.ordinary-failed")!)).toMatchObject({attempts:2,receipt:{failed:1,reasons:["storage unavailable"]}});
});


it("keeps canonical assistant source and playback while model history uses a transformed projection", async () => {
 const t=setup();const userText="我喜欢研究北宋历史。";
 const playback={interrupted:true,incomplete:true,spokenPrefix:"明白了。",modelTextOffset:4};
 t.store.appendTurn("projection","user",userText);
 t.store.appendTurn("projection","assistant","明白了。后半句尚未播放。",undefined,playback as any);
 const turns=t.store.listSessionTurns("projection");
 const projected=conversationHistory(turns);
 expect(projected[1].content).not.toBe(turns[1].content);
 expect(projected[1].content).toContain("用户在此打断");
 const service=t.service();
 const remember=vi.spyOn(service,"rememberTurn").mockResolvedValue(memoryWriteReceipt({written:1,cardIds:["canonical"]}));
 const result=await service.ensureTurnMemory({sessionId:"projection",responseId:"raw-source",userText,turns});
 expect(result.written).toBe(1);
 expect(remember.mock.calls[0][2]).toEqual(turns);
 expect(remember.mock.calls[0][2]?.[1].playback).toEqual(playback);
 expect(t.store.listSessionTurns("projection")).toEqual(turns);
});

it.each(["assistant", "user", "missing-id"])("persists invalid %s source failure across restart without an interruption receipt", async kind => {
 const t=setup();const userText="我喜欢研究北宋历史。";
 t.store.appendTurn("invalid","user",userText);
 t.store.appendTurn("invalid","assistant","明白了。");
 const turns=t.store.listSessionTurns("invalid");
 const supplied=kind==="missing-id"?{...turns[0],id:999999}:{...turns[kind==="user"?0:1],content:"伪造的来源内容"};
 const input={sessionId:"invalid",responseId:"invalid-source",userText,turns:[supplied]};
 const first=await t.service().ensureTurnMemory(input);
 expect(first.failed).toBe(1);expect(first.reasons.join()).toContain("补充来源");
 expect(JSON.parse(t.store.getState("mem0.turn-write.v1.invalid-source")!)).toMatchObject({attempts:1,receipt:first});
 const restarted=t.restart();await restarted.resumePendingTurnMemories();
 const second=await restarted.ensureTurnMemory(input);
 expect(second.failed).toBe(1);expect(second.reasons.join()).not.toContain("中断");
 expect(JSON.parse(t.store.getState("mem0.turn-write.v1.invalid-source")!)).toMatchObject({attempts:2,receipt:second});
 const next=t.restart();await next.resumePendingTurnMemories();
 expect(JSON.parse(t.store.getState("mem0.turn-write.v1.invalid-source")!).attempts).toBe(2);
 expect(t.complete).not.toHaveBeenCalled();expect(t.backend.add).not.toHaveBeenCalled();
});


it("historical recheck preserves ordinary dream checkpoints and cannot auto-resume paid mutations", async () => {
  const t=setup(); const service=t.service();
  t.store.appendTurn('historical','user','我喜欢阅读历史书。');
  const turns=t.store.listSessionTurns('historical');
  const digest=createHash('sha256').update(JSON.stringify(turns)).digest('hex');
  const oldKey=`mem0.dream.segment.v4.historical.0.${digest}`;
  const old=JSON.stringify({completed:true,receipt:memoryWriteReceipt({existing:1})});
  t.store.setState(oldKey,old);
  const extract=vi.spyOn(service as any,'extractMemoryCandidates').mockResolvedValue({candidates:[],rejected:0,issues:[]});
  await service.dreamSessionReceipt('historical',turns);expect(extract).not.toHaveBeenCalled();
  await service.recheckHistoricalSession('a'.repeat(64),'historical',turns);expect(extract).toHaveBeenCalledTimes(1);
  expect(t.store.getState(oldKey)).toBe(old);
  t.store.setState('mem0.mutation.index.v2',JSON.stringify(['budgeted']));
  t.store.setState('mem0.mutation.v2.budgeted',JSON.stringify({status:'pending',attempts:1,card,metadata:{recoveryJobId:'a'.repeat(64)}}));
  const reconcile=vi.spyOn(service as any,'reconcileAndWrite');
  await service.resumePendingMemoryMutations();expect(reconcile).not.toHaveBeenCalled();
});
