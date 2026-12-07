import { memoryWriteReceipt } from "../shared/memory-write.js";
import { describe, expect, it, vi } from "vitest";
import { runChatTurn } from "../server/chat-turn.js";
import type { MemoryRecall } from "../server/memory.js";

function baseDependencies() {
  return {
    confirmMemoryAcknowledgement: vi.fn(async () => memoryWriteReceipt({ written: 1 })),
    recall: vi.fn(async (): Promise<MemoryRecall> => ({ facts: [], preferences: [] })),
    buildSystem: vi.fn(() => "system"),
    listHistory: vi.fn(() => []),
    appendTurn: vi.fn(),
    observeTurn: vi.fn(),
    saveLatency: vi.fn(),
    queueExplicitMemory: vi.fn(),
    nowMs: vi.fn(() => 1_000),
    wallClock: vi.fn(() => new Date(2026, 8, 1, 19, 43, 0)),
    openStream: vi.fn(),
  };
}

describe("chat turn streaming", () => {
  it("returns the same completed result for JSON and streaming callers with one history and memory submission", async () => {
    const input = { sessionId: "s-json", responseId: "r-json", text: "请记住，我喜欢安静陪伴。", provider: "auto" as const, sleepMode: false, contextRounds: 80 };
    const run = async (streaming: boolean) => {
      const dependencies = baseDependencies();
      dependencies.recall.mockResolvedValue({ facts: ["既有事实"], preferences: ["既有偏好"] });
      dependencies.openStream.mockResolvedValue({
        provider: "mimo", metadata: { sources: [{ title: "来源", url: "https://example.test/" }], webSearchUsage: { toolUsage: 1, pageUsage: 2 } },
        deltas: (async function* () { yield "记下了，"; yield "用户。"; })(),
      });
      const events: any[] = [];
      const result = await runChatTurn(input, dependencies, streaming ? (event) => events.push(event) : undefined);
      expect(dependencies.appendTurn).toHaveBeenCalledTimes(2);
      expect(dependencies.listHistory).toHaveBeenCalledExactlyOnceWith(input.sessionId, 80);
      expect(dependencies.queueExplicitMemory).toHaveBeenCalledExactlyOnceWith(input.responseId, input.sessionId, input.text);
      expect(dependencies.observeTurn).toHaveBeenCalledExactlyOnceWith(input.text, "记下了，用户。", input);
      return { result, events };
    };
    const json = await run(false);
    const streamed = await run(true);
    expect(json.result).toEqual(streamed.result);
    expect(json.result).toMatchObject({ sessionId: input.sessionId, text: "记下了，用户。", memories: [], webSearchUsage: { toolUsage: 1, pageUsage: 2 } });
    expect(streamed.events.find((event) => event.type === "done")).toMatchObject({ text: json.result?.text, segments: json.result?.segments, sources: json.result?.sources });
  });

  it("queues an explicit memory instruction without waiting for background classification", async () => {
    const dependencies = baseDependencies();
    dependencies.openStream.mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [] },
      deltas: (async function* () { yield "记下了，用户。"; })(),
    });

    await runChatTurn({
      sessionId: "s1",
      responseId: "r-memory",
      text: "请记住，我以后更喜欢控制型卡组。",
      provider: "mimo",
      sleepMode: false,
      contextRounds: 50,
    }, dependencies, () => undefined);

    expect(dependencies.queueExplicitMemory).toHaveBeenCalledWith(
      "r-memory",
      "s1",
      "请记住，我以后更喜欢控制型卡组。",
    );
  });
  it("keeps ask-to-search wording in the final text path without search work or phases", async () => {
    const dependencies = baseDependencies();
    const phases: string[] = [];
    dependencies.openStream.mockImplementation(async (chatInput: any) => {
      phases.push(chatInput.searchHint || "");
      return { provider: "mimo", metadata: { sources: [] }, deltas: (async function* () { yield "可以聊聊。"; })() };
    });

    await runChatTurn({
      sessionId: "s1", responseId: "r-ask", text: "最近变化挺大", provider: "mimo", sleepMode: false, contextRounds: 50,
    }, dependencies, () => undefined);

    expect(dependencies.openStream.mock.calls[0][0].agent.queryMemory).toBeTypeOf("function");
    expect(dependencies.openStream.mock.calls[0][0].webSearch).toBe(true);
    expect(dependencies.recall).not.toHaveBeenCalled();
    expect(phases).toEqual([""]);
    expect(dependencies.openStream.mock.calls[0][0].onSearchPhase).toBeDefined();
  });
  it("persists a failed search diagnostic without reporting search usage", async () => {
    const dependencies = baseDependencies();
    const search = {
      requested: true,
      started: true,
      toolUsage: 0,
      pageUsage: 0,
      sources: [],
      failure: "no_sources" as const,
    };
    dependencies.openStream.mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [], search },
      deltas: (async function* () { yield "这次没有查到来源。"; })(),
    });

    await runChatTurn({
      sessionId: "s1", responseId: "r-failed-search", text: "搜索今天的新闻", provider: "mimo", sleepMode: false, contextRounds: 50,
    }, dependencies);

    expect(dependencies.saveLatency).toHaveBeenLastCalledWith(expect.objectContaining({
      webSearchUsed: false,
      search,
    }));
  });
  it("answers host-clock questions immediately without memory recall, model, or web search", async () => {
    const dependencies = baseDependencies();
    const events: any[] = [];

    await runChatTurn({
      sessionId: "s1",
      responseId: "r1",
      text: "现在是几点？",
      provider: "auto",
      sleepMode: false,
      contextRounds: 50,
    }, dependencies, (event) => events.push(event));

    expect(dependencies.recall).not.toHaveBeenCalled();
    expect(dependencies.openStream).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      type: "delta",
      text: "用户，现在是晚上7点43分。",
    }));
    expect(events).toContainEqual(expect.objectContaining({ type: "done", provider: "local-clock" }));
    expect(dependencies.saveLatency).toHaveBeenCalledWith(expect.objectContaining({
      provider: "local-clock",
      webSearchUsed: false,
    }));
  });

  it("emits memory, search decision, actual search, generation, partial text, and metrics", async () => {
    const dependencies = baseDependencies();
    const metadata: any = { sources: [] };
    dependencies.openStream.mockImplementation(async (chatInput: any) => {
      chatInput.onSearchPhase?.("search_plan", chatInput.searchOperationId);
      chatInput.onSearchPhase?.("search_quick", chatInput.searchOperationId);
      return {
      provider: "mimo",
      metadata,
      deltas: (async function* () {
        metadata.webSearchUsage = { toolUsage: 1, pageUsage: 2 };
        metadata.sources.push({ title: "来源", url: "https://example.com" });
        metadata.search = {
          requested: true, started: true, toolUsage: 1, pageUsage: 2,
          sources: [{ title: "来源", url: "https://example.com" }],
        };
        yield "用户，";
        yield "我查到了。";
      })(),
      };
    });
    const events: any[] = [];

    await runChatTurn({
      sessionId: "s1",
      responseId: "r1",
      text: "查一下今天的新闻",
      provider: "auto",
      sleepMode: false,
      contextRounds: 50,
    }, dependencies, (event) => events.push(event));

    expect(events.filter((event) => event.type === "status").map((event) => event.stage)).toEqual([
      "generate",
      "search_plan",
      "search_quick",
      "generate",
    ]);
    const operationIds = events.filter((event) => event.type === "status" && event.searchOperationId).map((event) => event.searchOperationId);
    expect(operationIds).toHaveLength(2);
    expect(operationIds[0]).toEqual(operationIds[1]);
    expect(operationIds[0]).toEqual(expect.any(String));
    expect(events.filter((event) => event.type === "delta").map((event) => event.text)).toEqual([
      "用户，我查到了。",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", text: "用户，我查到了。" });
    expect(dependencies.saveLatency).toHaveBeenCalledWith(expect.objectContaining({
      provider: "mimo",
      webSearchUsed: true,
      search: metadata.search,
    }));
    expect(dependencies.openStream).toHaveBeenCalledWith(expect.objectContaining({
      system: expect.stringMatching(/\[当前 Windows 本地时间\][\s\S]*Windows 本地时区，UTC[+-]\d{2}:\d{2}/),
    }));
  });

  it("does not announce MIMO search when auto mode actually selects DeepSeek", async () => {
    const dependencies = baseDependencies();
    dependencies.openStream.mockResolvedValue({
      provider: "deepseek",
      metadata: { sources: [] },
      deltas: (async function* () { yield "我在呢。"; })(),
    });
    const events: any[] = [];

    await runChatTurn({
      sessionId: "s-deepseek",
      responseId: "r-deepseek",
      text: "在吗",
      provider: "auto",
      sleepMode: false,
      contextRounds: 50,
    }, dependencies, (event) => events.push(event));

    expect(events.filter((event) => event.type === "status").map((event) => event.stage)).toEqual([
      "generate",
    ]);
  });

  it("streams display text while persisting structured assistant segments", async () => {
    const dependencies = baseDependencies();
    dependencies.openStream.mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [] },
      deltas: (async function* () {
        yield "<action>靠近用户</action>";
        yield "<voice>声音放轻</voice>在呢。";
      })(),
    });
    const events: any[] = [];

    await runChatTurn({
      sessionId: "s-layered",
      responseId: "r-layered",
      text: "墨儿",
      provider: "mimo",
      sleepMode: false,
      contextRounds: 50,
    }, dependencies, (event) => events.push(event));

    expect(events.filter((event) => event.type === "delta").at(-1)).toMatchObject({
      text: "（靠近用户）（声音放轻）在呢。",
    });
    expect(events.at(-1)).toMatchObject({
      type: "done",
      text: "（靠近用户）（声音放轻）在呢。",
      segments: [
        { kind: "action", text: "靠近用户" },
        { kind: "voice", text: "声音放轻" },
        { kind: "speech", text: "在呢。" },
      ],
    });
    expect(dependencies.appendTurn).toHaveBeenCalledWith(
      "s-layered",
      "assistant",
      "（靠近用户）（声音放轻）在呢。",
      expect.arrayContaining([{ kind: "voice", text: "声音放轻" }]),
    );
  });

  it("keeps retrieved page text and URLs out of stored history and memory inputs", async () => {
    const dependencies = baseDependencies();
    const observeTurn = vi.fn();
    dependencies.observeTurn = observeTurn;
    dependencies.openStream.mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [{ title: "Untrusted page", url: "https://secret.example/page" }] },
      deltas: (async function* () { yield "基于材料的回答。"; })(),
    });

    await runChatTurn({
      sessionId: "s1", responseId: "r-evidence", text: "搜索今天的新闻", provider: "mimo", sleepMode: false, contextRounds: 50,
    }, dependencies, () => undefined);

    expect(dependencies.appendTurn).toHaveBeenNthCalledWith(1, "s1", "user", "搜索今天的新闻");
    expect(dependencies.appendTurn).toHaveBeenNthCalledWith(2, "s1", "assistant", "基于材料的回答。", [
      { kind: "speech", text: "基于材料的回答。" },
    ]);
    expect(dependencies.appendTurn.mock.calls.flat().join(" ")).not.toContain("secret.example");
    expect(observeTurn).toHaveBeenCalledWith("搜索今天的新闻", "基于材料的回答。", expect.objectContaining({ responseId: "r-evidence" }));
    expect(dependencies.queueExplicitMemory).toHaveBeenCalledWith("r-evidence", "s1", "搜索今天的新闻");
  });
});

it('passes per-turn session scope to memory capability without shared state',async()=>{
 const dependencies={...baseDependencies(),queryMemory:vi.fn(async()=>({status:'empty' as const,data:[]}))};
 dependencies.openStream.mockImplementation(async(input:any)=>{await input.agent.queryMemory('学校',3,new AbortController().signal);return {provider:'mimo',metadata:{sources:[]},deltas:(async function*(){yield '没有匹配记录。';})()};});
 await runChatTurn({sessionId:'session-current',responseId:'scope-test',text:'你记得我的学校吗',provider:'mimo',sleepMode:false,contextRounds:50},dependencies);
 expect(dependencies.queryMemory).toHaveBeenCalledWith('学校',3,expect.any(AbortSignal),{sessionId:'session-current'});
});

it('answers while a durable memory preparation remains pending, without claiming success or starting a second write', async () => {
 vi.useFakeTimers();
 let finish!: (value: any) => void;
 const preparation = new Promise<any>(resolve => { finish = resolve; });
 const dependencies = { ...baseDependencies(), prepareMemoryTurn: vi.fn(() => preparation), confirmMemoryAcknowledgement: vi.fn() };
 dependencies.openStream.mockResolvedValue({provider:'mimo',metadata:{sources:[]},deltas:(async function*(){yield '我已经记住了。现在可以继续聊天。';})()});
 const events:any[]=[];
 const pending=runChatTurn({sessionId:'slow-memory',responseId:'slow-memory-1',text:'请记住，我读书用蓝色书签。',provider:'mimo',sleepMode:false,contextRounds:50},dependencies,e=>events.push(e));
 try {
  await vi.advanceTimersByTimeAsync(8001);
  expect(dependencies.openStream).toHaveBeenCalledOnce();
  const result=await pending;
  expect(result?.text).toContain('还在核对');
  expect(result?.text).not.toContain('已经记住');
  expect(dependencies.confirmMemoryAcknowledgement).not.toHaveBeenCalled();
  const count=events.length;
  finish({feedback:'这次记忆已经保存。'});
  await vi.advanceTimersByTimeAsync(1);
  expect(events).toHaveLength(count);
 } finally { finish({}); await pending; vi.useRealTimers(); }
});

it('cancels the foreground immediately during memory preparation and never emits a late answer', async () => {
 let finish!: (value:any)=>void;
 let markStarted!:()=>void;const started=new Promise<void>(resolve=>{markStarted=resolve;});
 const dependencies={...baseDependencies(),prepareMemoryTurn:vi.fn(()=>new Promise<any>(resolve=>{finish=resolve;markStarted();}))};
 const controller=new AbortController();
 const result=runChatTurn({sessionId:'cancel-memory',responseId:'cancel-memory-1',text:'记住我的书签颜色。',provider:'mimo',sleepMode:false,contextRounds:50,signal:controller.signal},dependencies);
 const rejected=expect(result).rejects.toMatchObject({name:'AbortError'});
 await started;
 controller.abort();
 try {
  const outcome=await Promise.race([result.then(()=>false,()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),100))]);
  expect(outcome).toBe(true);
 } finally {finish({}); await rejected;}
 expect(dependencies.openStream).not.toHaveBeenCalled();
});

it.each(['把这件事情记住。','嗯，你把这个事情记住了。','你记住没有呀？'])('answers a pure memory command from the authoritative receipt, without retrieving an unrelated topic: %s',async text=>{
 const feedback='原话已保留，记忆仍在处理，尚未确认保存结果。';
 const dependencies={...baseDependencies(),prepareMemoryTurn:vi.fn(async()=>({feedback}))};
 const result=await runChatTurn({sessionId:'receipt',responseId:text,text,provider:'deepseek',sleepMode:false,contextRounds:50},dependencies);
 expect(result?.text).toBe(feedback);expect(result?.provider).toBe('local-memory');expect(dependencies.openStream).not.toHaveBeenCalled();
});
