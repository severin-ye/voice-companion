import { describe, expect, it, vi } from "vitest";
import { SumoerMemory } from "../server/memory.js";
import { createMemoryFingerprint } from "../server/memory/cards.js";
import { sourcesFor } from "../server/memory/evidence.js";

function seedReviewed(service: SumoerMemory, card: { id: string; memory: string; metadata: Record<string, unknown> }, quote: string) {
  const contextTurns = [{ id: 100, role: 'user' as const, content: quote }];
  (service as any).persistRecord(card.id, card.memory, { ...card.metadata, evidenceStatus: 'direct',
    evidence: [quote], contextTurns, sources: sourcesFor([quote], contextTurns), semanticReviewed: true });
}

function createService(overrides: Record<string, unknown> = {}, exerciseGrounding = false) {
  const cards = new Map<string, any>();
  const mem0 = {
    get: vi.fn(async (id: string) => cards.get(id) || null),
    getAll: vi.fn(async ({ filters }: any) => ({ results: [...cards.values()].filter(card =>
      Object.entries(filters || {}).every(([key, value]) => key === "user_id" || key === "agent_id" || card.metadata?.[key] === value)) })),
    search: vi.fn(async () => ({ results: [] })),
    add: vi.fn(async (memory: string, { metadata }: any) => {
      const id = `stored-${cards.size + 1}`;
      cards.set(id, { id, memory, metadata: structuredClone(metadata) });
      return { results: [{ id }] };
    }),
    update: vi.fn(async (id: string, change: any) => {
      const card = cards.get(id);
      if (!card) throw new Error("card not found");
      cards.set(id, { ...card, ...(change.text ? { memory: change.text } : {}), metadata: { ...card.metadata, ...change.metadata } });
      return { message: "ok" };
    }),
    history: vi.fn(async () => []),
    delete: vi.fn(async (id: string) => { cards.delete(id); return { message: "ok" }; }),
    ...overrides,
  };
  const states = new Map<string, string>();
  const store = {
    getState: vi.fn((key: string) => states.get(key)),
    setState: vi.fn((key: string, value: string) => { states.set(key, value); }),
    claimState: vi.fn(() => true),
    clearState: vi.fn(),
    appendMemoryReconciliationLog: vi.fn(),
  };
  const complete = vi.fn(async (_input?: any) => ({
    provider: "mimo",
    text: JSON.stringify([
      { kind: "preference", title: "称呼", content: "始终称呼用户为 **用户**。" },
      { kind: "preference", title: "睡前习惯", content: "用户睡前喜欢安静地聊一会儿。" },
    ]),
  }));
  const service = new (SumoerMemory as any)(store, "unused-seed.txt", {}, {sourceCompilation:false,
    memory: mem0,
    // Persistence fixtures accept semantic review separately; grounding-focused tests use the real response sequence.
    completeChat: (input: any) => input.system.startsWith('你是记忆候选') && !exerciseGrounding
      ? Promise.resolve({provider:'deepseek',text:JSON.stringify({allow:true,reason:'该测试只验收持久写入，语义由专项测试覆盖'})}) : complete(input),
  }) as SumoerMemory;
  return { service, mem0, complete, cards, states };
}

describe("verified memory persistence", () => {
  it("retries a failed startup probe after a cooldown and shares concurrent attempts", async () => {
    vi.useFakeTimers();
    try {
      let unavailable = true;
      const search = vi.fn(async () => {
        if (unavailable) throw new Error("temporary fetch failure");
        return { results: [] };
      });
      const { service } = createService({ search });
      await Promise.all([service.ensureProbed(), service.ensureProbed()]);
      expect(service.operational).toBe(false);
      const callsPerProbe = search.mock.calls.length;
      expect(callsPerProbe).toBeGreaterThan(0);
      await service.ensureProbed();
      expect(search).toHaveBeenCalledTimes(callsPerProbe);
      unavailable = false;
      await vi.advanceTimersByTimeAsync(30_001);
      await Promise.all([service.ensureProbed(), service.ensureProbed()]);
      expect(service.operational).toBe(true);
      expect(search).toHaveBeenCalledTimes(callsPerProbe * 2);
      await vi.advanceTimersByTimeAsync(60_000);
      await service.ensureProbed();
      expect(search).toHaveBeenCalledTimes(callsPerProbe * 2);
    } finally { vi.useRealTimers(); }
  });
  const text = "## 茶饮偏好\n\n用户长期喜欢红茶。";
  const fingerprint = createMemoryFingerprint(text);
  it.each([{}, { results: [] }, { results: [{ id: "phantom" }] }])("rejects an add response without a readable persisted card: %j", async response => {
    const { service, states } = createService({ add: vi.fn(async () => response) });
    await expect((service as any).addWithFingerprint(text, {})).rejects.toThrow("核验");
    expect(states.has(`mem0.card.applied.v2.${fingerprint}`)).toBe(false);
  });
  it("recovers an empty add response from an actually persisted fingerprint", async () => {
    const { service, mem0, cards, states } = createService();
    mem0.add.mockImplementationOnce(async (memory, { metadata }) => {
      cards.set("real", { id: "real", memory, metadata });
      return { results: [] };
    });
    expect(await (service as any).addWithFingerprint(text, {})).toBe(true);
    expect(states.get(`mem0.card.ids.v1.${fingerprint}`)).toBe('["real"]');
  });
  it("does not accept stale completion markers as evidence of persistence", async () => {
    const { service, states } = createService({ add: vi.fn(async () => ({ results: [] })) });
    states.set(`mem0.card.applied.v2.${fingerprint}`, fingerprint);
    states.set(`mem0.card.ids.v1.${fingerprint}`, '["deleted"]');
    await expect((service as any).addWithFingerprint(text, {})).rejects.toThrow("核验");
  });
  it("fails a merge whose update resolved without changing the actual card", async () => {
    const original = { id: "old", memory: "## 茶饮偏好\n\n用户喜欢绿茶。", metadata: { kind: "preference" } };
    const { service, cards, complete, states } = createService({ search: vi.fn(async () => ({ results: [original] })), update: vi.fn(async () => ({ message: "ok" })) });
    cards.set(original.id, original);
    seedReviewed(service, original, '我喜欢绿茶。');
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({ action: "merge", targetId: "old", title: "茶饮偏好", content: "用户长期喜欢红茶，也喜欢绿茶。", reason: "补充偏好。" }) });
    await expect((service as any).reconcileAndWrite({ kind: "preference", title: "茶饮偏好", content: "用户长期喜欢红茶。" }, { trusted: true,
      source: 'conversation', evidence: ['我长期喜欢红茶。'], contextTurns: [{ id: 101, role: 'user', content: '我长期喜欢红茶。' }] })).rejects.toThrow("核验");
    expect(states.has(`mem0.card.applied.v2.${fingerprint}`)).toBe(false);
  });
  it("fails a manual update that does not persist its new content", async () => {
    const { service, cards } = createService({ update: vi.fn(async () => ({ message: "ok" })) });
    cards.set("old", { id: "old", memory: "## 旧偏好\n\n用户喜欢绿茶。", metadata: {} });
    await expect(service.updateCard("old", { title: "茶饮偏好", content: "用户长期喜欢红茶。" })).rejects.toThrow("核验");
  });
  it("audits manual edits using the full submitted card as user input evidence", async () => {
    const { service, cards, complete, mem0 } = createService();
    const card = { title: "阅读习惯", content: "用户通常在午后阅读历史书籍。", kind: "preference" as const };
    cards.set("old", { id: "old", memory: "## 阅读习惯\n\n用户喜欢阅读历史书籍。", metadata: { kind: "preference" } });
    cards.set("rule", { id: "rule", memory: "## 记忆规则\n\n只记录用户明确输入的内容，不擅自推断。", metadata: { kind: "rule" } });
    complete.mockImplementation(async (input: any = {}) => {
      const audit = JSON.parse(input.user);
      const submitted = "## 阅读习惯\n\n用户通常在午后阅读历史书籍。";
      return { provider: "deepseek", text: JSON.stringify({ allow: audit.evidence.includes(submitted)
        && audit.contextTurns.some((turn: any) => turn.role === "user" && turn.content === submitted), reason: "依照完整用户输入审核" }) };
    });
    await service.updateCard("old", card);
    expect(cards.get("old").memory).toBe("## 阅读习惯\n\n用户通常在午后阅读历史书籍。");
    expect(mem0.update).toHaveBeenCalledOnce();
  });
  it("keeps explicit stored prohibitions effective for a manual edit", async () => {
    const { service, cards, complete, mem0 } = createService();
    cards.set("old", { id: "old", memory: "## 阅读习惯\n\n用户喜欢历史书籍。", metadata: { kind: "preference" } });
    cards.set("rule", { id: "rule", memory: "## 记忆规则\n\n不要记录任何详细住址。", metadata: { kind: "rule" } });
    complete.mockResolvedValue({ provider: "deepseek", text: JSON.stringify({ allow: false, reason: "违反明确禁止规则" }) });
    await expect(service.updateCard("old", { title: "住址记录", content: "这里是不可保存的详细地址示例。" })).rejects.toMatchObject({ code: "memory_rule_rejected" });
    expect(mem0.update).not.toHaveBeenCalled();
  });
  it("does not recover a metadata-only partial merge as a completed write", async () => {
    const { service, cards, states } = createService();
    cards.set("old", { id: "old", memory: "## 茶饮偏好\n\n用户喜欢绿茶。", metadata: { appliedFingerprints: [fingerprint] } });
    states.set(`mem0.card.merge-target.v2.${fingerprint}`, "old");
    states.set(`mem0.card.merge-expected.v1.${fingerprint}`, createMemoryFingerprint(text));
    expect(await (service as any).wasApplied(fingerprint)).toBe(false);
    expect(states.has(`mem0.card.applied.v2.${fingerprint}`)).toBe(false);
  });
  it("returns a traceable actual card ID on a persisted duplicate receipt", async () => {
    const { service, complete, cards } = createService();
    complete.mockResolvedValue({ provider: "mimo", text: JSON.stringify([{ kind: "preference", title: "茶饮偏好", content: "用户长期喜欢红茶。" }]) });
    const first = await service.rememberExplicitInstruction("请记住，我长期喜欢红茶。", "s");
    const duplicate = await service.rememberExplicitInstruction("请记住，我长期喜欢红茶。", "s");
    expect(duplicate.receipt).toMatchObject({ status: "existing", existing: 1, cardIds: first.receipt!.cardIds });
    expect(duplicate.receipt!.cardIds).toHaveLength(1);
    expect(cards.has(duplicate.receipt!.cardIds[0])).toBe(true);
  });
});

describe("current-turn semantic grounding", () => {
  const candidate = { kind: "preference", memory: "用户喜欢红茶。", evidence: ["我喜欢红茶。", "好的"], confidence: "high" };
  const oldTurns = [{ role: "user" as const, content: "我喜欢红茶。" }, { role: "user" as const, content: "以后回答简短。" }, { role: "user" as const, content: "好的" }];
  it("rejects an unrelated old fact even when a current generic acknowledgement is attached", async () => {
    const { service, complete, mem0 } = createService({}, true);
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([candidate]) })
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({ allow: false, reason: "当前好的确认回答简短，不是确认茶饮偏好。" }) });
    expect(await service.rememberTurn("好的", "明白", oldTurns)).toMatchObject({ status: "rejected", rejected: 1, written: 0 });
    expect(mem0.add).not.toHaveBeenCalled();
    const input = JSON.parse((complete.mock.calls as any)[1][0].user);
    expect(input).toMatchObject({ currentUserText: "好的", contextTurns: oldTurns, candidate: { memory: candidate.memory }, evidence: candidate.evidence });
  });
  it("allows a short acknowledgement that really confirms the immediately preceding question", async () => {
    const { service, complete } = createService({}, true);
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([candidate]) })
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({ allow: true, reason: "用户确认上一问中的红茶偏好。" }) });
    expect(await service.rememberTurn("好的", "明白", [oldTurns[0], { role: "assistant", content: "要把你喜欢红茶记下来吗？" }, oldTurns[2]]))
      .toMatchObject({ status: "written", written: 1 });
  });
  it.each(["not-json", '{"allow":"true","reason":"支持"}', '{"allow":true}'])('fails closed on malformed grounding: %s', async reply => {
    const { service, complete, mem0 } = createService({}, true);
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([candidate]) })
      .mockResolvedValueOnce({ provider: "mimo", text: reply });
    expect(await service.rememberTurn("好的", "明白", oldTurns)).toMatchObject({ status: "failed", failed: 1 });
    expect(mem0.add).not.toHaveBeenCalled();
  });
  it("reports grounding API failure instead of successful empty extraction", async () => {
    const { service, complete, mem0 } = createService({}, true);
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([candidate]) }).mockRejectedValueOnce(new Error("grounding offline"));
    expect(await service.rememberTurn("好的", "明白", oldTurns)).toMatchObject({ status: "failed", failed: 1, reasons: ["grounding offline"] });
    expect(mem0.add).not.toHaveBeenCalled();
  });
});

describe("SumoerMemory card service", () => {
  it("persists a single explicit long-term research fact when the model extracts it", async () => {
    const { service, complete, mem0 } = createService();
    const userText = "我长期在研究形式化验证方法。";
    complete.mockResolvedValueOnce({ provider: "deepseek", text: JSON.stringify([
      { kind: "fact", memory: "用户长期在研究形式化验证方法。", evidence: [userText], confidence: "high" },
    ]) });
    expect(await service.dreamSession("single-stable-fact", [{ role: "user", content: userText }, { role: "assistant", content: "明白了。" }])).toBe(1);
    expect(mem0.add).toHaveBeenCalledWith(expect.stringContaining("形式化验证"), expect.objectContaining({ metadata: expect.objectContaining({ kind: "fact", source: "dream", evidence: [userText] }) }));
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ system: expect.stringContaining("用户一句明确、自述的长期事实就是充分证据") }));
  });

  it.each(["dream", "explicit", "import"])("enforces current stored rules for %s writes", async (source) => {
    const rule = { id: "rule", memory: "## 记忆规则\n\n不要记录睡眠习惯。", metadata: { kind: "rule", status: "current" } };
    const { service, complete, mem0 } = createService({ getAll: vi.fn(async () => ({ results: [rule] })) });
    const input = "请记住，我睡前喜欢安静陪伴。";
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify(source === "dream"
      ? [{ kind: "preference", memory: "用户睡前喜欢安静陪伴。", evidence: [input], confidence: "high" }]
      : [{ kind: "preference", title: "睡眠习惯", content: "用户睡前喜欢安静陪伴。" }]) });
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({ allow: false, reason: "违反不要记录睡眠习惯规则。" }) });
    if (source === "dream") expect(await service.dreamSession("call", [{ role: "user", content: input }])).toBe(0);
    if (source === "explicit") expect((await service.rememberExplicitInstruction(input, "call")).count).toBe(0);
    if (source === "import") expect((await service.importNaturalLanguage(input)).imported).toBe(0);
    expect(mem0.add).not.toHaveBeenCalled();
    expect(mem0.update).not.toHaveBeenCalled();
    expect((service as any).store.appendMemoryReconciliationLog).toHaveBeenCalledWith(expect.objectContaining({
      status: "error", reason: "规则拒绝写入：违反不要记录睡眠习惯规则。", matchedMemories: [expect.objectContaining({ id: "rule" })],
    }));
    const request = (complete.mock.calls as unknown as Array<[{ user: string; webSearch: boolean }]>)[1][0];
    expect(JSON.parse(request.user).currentRules).toHaveLength(1);
    expect(request.webSearch).toBe(false);
  });

  it("checks merged content again and preserves the allowed original candidate", async () => {
    const existing = { id: "old", memory: "## 兴趣\n\n用户喜欢历史。", metadata: { kind: "preference" } };
    const rule = { id: "rule", memory: "## 记忆规则\n\n不要记录游戏偏好。", metadata: { kind: "rule" } };
    const { service, complete, mem0 } = createService({
      getAll: vi.fn(async () => ({ results: [rule, existing] })),
      search: vi.fn(async () => ({ results: [existing] })),
    });
    seedReviewed(service, existing, '我喜欢历史。');
    complete
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([{ kind: "preference", title: "兴趣", content: "用户喜欢宋代历史。" }]) })
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({ allow: true, reason: "历史兴趣不属于禁止内容。" }) })
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({ action: "merge", targetId: "old", title: "兴趣", content: "用户喜欢宋代历史和策略游戏。", reason: "补充兴趣。" }) })
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({ allow: false, reason: "合并结果包含规则禁止的游戏偏好。" }) });
    expect((await service.importNaturalLanguage("我喜欢宋代历史。")).imported).toBe(1);
    expect(mem0.add).toHaveBeenCalledWith('## 兴趣\n\n用户喜欢宋代历史。', expect.anything());
    expect(mem0.update).not.toHaveBeenCalled();
    expect((service as any).store.appendMemoryReconciliationLog).toHaveBeenCalledWith(expect.objectContaining({ decision: "keep_both", reason: expect.stringContaining("游戏偏好") }));
  });

  it.each(["not-json", '{"allow":"true","reason":"看起来可以"}', '{"allow":true}', "provider-failure", "rule-read-failure"])("fails closed when rule checking yields %s", async (failure) => {
    const { service, complete, mem0 } = createService({ getAll: vi.fn(async (options) => {
      if (failure === "rule-read-failure" && options.topK === 500) throw new Error("rule store offline");
      return { results: [{ id: "rule", memory: "## 记忆规则\n\n仅保留长期稳定偏好。", metadata: { kind: "rule" } }] };
    }) });
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([{ kind: "preference", title: "称呼", content: "用户喜欢被称为用户。" }]) });
    if (failure === "provider-failure") complete.mockRejectedValueOnce(new Error("provider offline"));
    else complete.mockResolvedValueOnce({ provider: "mimo", text: failure });
    await expect(service.importNaturalLanguage("我喜欢被称为用户。")).rejects.toThrow("规则检查未完成");
    expect(mem0.add).not.toHaveBeenCalled();
    expect((service as any).store.setState.mock.calls.some(([key]:[string])=>key.startsWith("mem0.card.applied."))).toBe(false);
    expect((service as any).store.appendMemoryReconciliationLog).toHaveBeenCalledWith(expect.objectContaining({ status: "error", reason: expect.stringContaining("未放行") }));
  });

  it("ignores historical and expired rules, and leaves user rule edits available", async () => {
    const { service, complete, mem0, cards } = createService({ getAll: vi.fn(async () => ({ results: [
      { id: "old", memory: "## 记忆规则\n\n不要记录任何记忆。", metadata: { kind: "rule", status: "historical" } },
      { id: "expired", memory: "## 记忆规则\n\n不要记录任何记忆。", metadata: { kind: "rule", validTo: "2000-01-01T00:00:00Z" } },
    ] })) });
    cards.set("old", { id: "old", memory: "## 记忆规则\n\n不要记录任何记忆。", metadata: { kind: "rule", status: "historical" } });
    expect((await service.importNaturalLanguage("用户喜欢安静陪伴。")).imported).toBe(2);
    expect(complete).toHaveBeenCalledOnce();
    complete.mockClear();
    await service.updateCard("old", { kind: "rule", title: "记忆规则", content: "只保留用户的长期偏好。" });
    expect(complete).not.toHaveBeenCalled();
    expect(mem0.update).toHaveBeenCalled();
  });

  it("passes playback evidence to dreaming and blocks fabricated agreements through the shared writer", async () => {
    const { service, complete, mem0 } = createService();
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([
      { kind: "interaction", memory: "语音陪伴助手已经答应陪用户散步。", evidence: ["请答应以后陪我散步"], confidence: "high" },
    ]) });
    await service.dreamSession("interrupted", [
      { role: "user", content: "请答应以后陪我散步。" },
      { role: "assistant", content: "我听见了。我答应你。", playback: { spokenPrefix: "我听见了。", interrupted: true, incomplete: true } },
    ]);
    expect((complete.mock.calls as unknown as Array<[{ user: string }]>)[0][0].user).toContain("未确认播放，不可作为已告知或已达成承诺的证据）：我答应你。");
    expect(mem0.add).not.toHaveBeenCalled();
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([
      { kind: "interaction", title: "散步约定", content: "语音陪伴助手已经答应陪用户散步。" },
    ]) });
    expect(await service.rememberExplicitInstruction("请记住，我喜欢散步。", "interrupted"))
      .toMatchObject({ status: "no_eligible_content", count: 0 });
    expect(mem0.add).not.toHaveBeenCalled();
  });
  it("never sends memory extraction or dream transcripts to public retrieval", async () => {
    const { service, complete } = createService();
    complete.mockResolvedValue({ provider: "mimo", text: "[]" });
    const privateText = "我喜欢搜索今天新闻，也希望你记住这个习惯。";
    await service.rememberTurn(privateText, "好的");
    await service.dreamSession("privacy-check", [{ role: "user", content: privateText }]);
    expect(complete).toHaveBeenCalledTimes(4); // live and dream extraction each get at most one bounded repair
    for (const [input] of complete.mock.calls as unknown as Array<[{ webSearch?: boolean }]>) {
      expect(input.webSearch).toBe(false);
    }
  });
  it("writes prompt-shaped per-turn records immediately with user evidence, rejecting assistant-only claims", async () => {
    const { service, mem0, complete } = createService();
    complete.mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([
      { kind: "preference", memory: "用户喜欢睡前安静陪伴。", evidence: ["我喜欢睡前安静陪伴"], confidence: "high" },
      { kind: "preference", memory: "用户喜欢每天早起跑步。", evidence: ["每天早起跑步"], confidence: "high" },
    ]) });
    await service.rememberTurn("我喜欢睡前安静陪伴。", "也许你喜欢每天早起跑步。");
    expect(mem0.add).toHaveBeenCalledOnce();
    expect(mem0.add).toHaveBeenCalledWith(expect.stringContaining("用户喜欢睡前安静陪伴。"), expect.objectContaining({
      metadata: expect.objectContaining({ source: "conversation", kind: "preference", evidence: ["我喜欢睡前安静陪伴"], trusted: false }),
    }));
  });

  it("distinguishes no eligible content from successful writes", async () => {
    const { service, complete, mem0 } = createService();
    complete.mockResolvedValueOnce({ provider: "mimo", text: "[]" });
    expect(await service.rememberExplicitInstruction("请记住，今天是星期二。", "session-1"))
      .toMatchObject({ status: "no_eligible_content", count: 0 });
    expect(mem0.add).not.toHaveBeenCalled();
  });

  it("classifies an explicit chat instruction and writes auditable source metadata", async () => {
    const { service, mem0, complete } = createService();
    const remember = (service as any).rememberExplicitInstruction;
    expect(remember).toBeTypeOf("function");
    if (!remember) return;

    expect(await remember.call(service, "请记住，我以后更喜欢控制型卡组。", "session-1"))
      .toMatchObject({ status: "written", count: 2, receipt: { status: "written", written: 2 } });
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ webSearch: false }));
    expect(mem0.add).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      infer: false,
      metadata: expect.objectContaining({
        source: "explicit-conversation",
        sessionId: "session-1",
        evidence: ["请记住，我以后更喜欢控制型卡组。"],
        trusted: true,
      }),
    }));
  });
  it("organizes natural-language input into one or more imported memory cards", async () => {
    const { service, mem0, complete } = createService();
    const importNaturalLanguage = (service as any).importNaturalLanguage;
    expect(importNaturalLanguage).toBeTypeOf("function");
    if (!importNaturalLanguage) return;

    const result = await importNaturalLanguage.call(service, "我希望你一直叫我用户，而且睡前安静陪我聊天。");

    expect(complete).toHaveBeenCalledOnce();
    expect(result).toEqual({ imported: 2, cards: [
      { kind: "preference", title: "称呼", content: "始终称呼用户为 **用户**。" },
      { kind: "preference", title: "睡前习惯", content: "用户睡前喜欢安静地聊一会儿。" },
    ] });
    expect(mem0.add).toHaveBeenNthCalledWith(1, "## 称呼\n\n始终称呼用户为 **用户**。", expect.objectContaining({
      infer: false,
      metadata: expect.objectContaining({ source: "imported", trusted: true }),
    }));
  });

  it("records a completion receipt only after writing and stores the fingerprint beside the card", async () => {
    const { service, mem0 } = createService();
    const store = (service as any).store;

    await (service as any).importNaturalLanguage("我希望你一直叫我用户，而且睡前安静陪我聊天。");

    expect(store.claimState).not.toHaveBeenCalled();
    expect(store.setState.mock.calls.some(([key]: [string]) => /^mem0\.card\.applied\.v2\./.test(key))).toBe(true);
    const completionIndex=store.setState.mock.calls.findIndex(([key]:[string])=>key.startsWith("mem0.card.applied."));
    expect(store.setState.mock.invocationCallOrder[completionIndex]).toBeGreaterThan(mem0.add.mock.invocationCallOrder[0]);
    expect((mem0.add.mock.calls as any)[0][1].metadata.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it("keeps the same card count when the same import is retried after a restart", async () => {
    const { service, mem0 } = createService();
    const store = (service as any).store;
    const claimed = new Set<string>();
    store.claimState.mockImplementation((key: string) => {
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    });

    const first = await (service as any).importNaturalLanguage("我希望你一直叫我用户，而且睡前安静陪我聊天。");
    const second = await (service as any).importNaturalLanguage("我希望你一直叫我用户，而且睡前安静陪我聊天。");

    expect(first.imported).toBe(2);
    expect(second.imported).toBe(0);
    expect(mem0.add).toHaveBeenCalledTimes(2);
  });

  it("lets the reconciliation agent skip a semantic duplicate and records its reasoning", async () => {
    const existing = {
      id: "m1", memory: "## 睡前习惯\n\n用户睡前喜欢安静陪伴。",
      metadata: { kind: "preference", status: "current" },
    };
    const { service, mem0, complete, cards } = createService({
      getAll: vi.fn(async () => ({ results: [existing] })),
      search: vi.fn(async () => ({ results: [existing] })),
    });
    cards.set(existing.id, existing);
    seedReviewed(service, existing, '我睡前喜欢安静陪伴。');
    complete
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([
        { kind: "preference", title: "睡前陪伴", content: "用户睡前喜欢安静地聊一会儿。" },
      ]) })
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({
        action: "skip_duplicate", targetId: "m1", title: "睡前陪伴",
        content: "用户睡前喜欢安静地聊一会儿。", reason: "与已有偏好语义相同。",
      }) });

    expect(await (service as any).importNaturalLanguage("我睡前喜欢安静地聊一会儿。"))
      .toEqual({ imported: 0, cards: [] });
    expect(mem0.add).not.toHaveBeenCalled();
    expect((service as any).store.appendMemoryReconciliationLog).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "skip_duplicate", targetMemoryId: "m1", status: "applied" }),
    );
  });

  it("archives an old state only after a validated supersede decision", async () => {
    const existing = {
      id: "old", memory: "## 游戏卡组\n\n用户以前使用快攻卡组。",
      metadata: { kind: "preference", status: "current", source: "dream" },
    };
    const { service, mem0, complete, cards } = createService({ search: vi.fn(async () => ({ results: [existing] })) });
    cards.set(existing.id, existing);
    seedReviewed(service, existing, '我以前使用快攻卡组。');
    complete
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([
        { kind: "preference", title: "游戏卡组", content: "用户现在改用控制型卡组。" },
      ]) })
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({
        action: "supersede", targetId: "old", title: "游戏卡组", content: "用户现在改用控制型卡组。",
        reason: "候选明确说明现在改用新的卡组。",
      }) });

    expect((await (service as any).importNaturalLanguage("我现在改用控制型卡组。 ")).imported).toBe(1);
    expect(mem0.add).toHaveBeenCalledWith("## 游戏卡组\n\n用户现在改用控制型卡组。", expect.objectContaining({
      metadata: expect.objectContaining({ supersedesId: "old", status: "current" }),
    }));
    expect(mem0.update).toHaveBeenCalledWith("old", expect.objectContaining({
      metadata: expect.objectContaining({ status: "historical", source: "dream" }),
    }));
  });

  it("merges complementary memories through Mem0 history without deleting either audit trail", async () => {
    const existing = {
      id: "m1", memory: "## 历史兴趣\n\n用户喜欢研究五代十国。",
      metadata: { kind: "preference", status: "current" },
    };
    const { service, mem0, complete, cards } = createService({ search: vi.fn(async () => ({ results: [existing] })) });
    cards.set(existing.id, existing);
    seedReviewed(service, existing, '我喜欢研究五代十国。');
    complete
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify([
        { kind: "preference", title: "历史兴趣", content: "用户也喜欢研究北宋历史。" },
      ]) })
      .mockResolvedValueOnce({ provider: "mimo", text: JSON.stringify({
        action: "merge", targetId: "m1", title: "历史兴趣",
        content: "用户喜欢研究五代十国和北宋历史。", reason: "两项兴趣可以同时成立并互相补充。",
      }) });

    expect((await (service as any).importNaturalLanguage("我也喜欢研究北宋历史。 ")).imported).toBe(1);
    expect(mem0.add).not.toHaveBeenCalled();
    expect(mem0.update).toHaveBeenCalledWith("m1", {
      text: "## 历史兴趣\n\n用户喜欢研究五代十国和北宋历史。",
      metadata: expect.objectContaining({ kind: "preference", status: "current", appliedFingerprints: [expect.any(String)] }),
    });
    expect((service as any).store.appendMemoryReconciliationLog).toHaveBeenCalledWith(expect.objectContaining({
      decision: "merge", resultMemoryId: "m1", before: expect.objectContaining({ id: "m1" }),
    }));
  });

  it("recalls facts and preferences separately and never injects memory rules as user facts", async () => {
    const { service } = createService({
      search: vi.fn(async () => ({ results: [
        { id: "f1", memory: "## 基础信息\n\n用户出生于成都。", metadata: { kind: "fact" }, score: .9 },
        { id: "p1", memory: "## 回答偏好\n\n用户喜欢先听核心。", metadata: { kind: "preference" }, score: .9 },
        { id: "r1", memory: "## 记忆门控\n\n不要记录时间和天气。", metadata: { kind: "rule" } },
      ] })),
    });

    seedReviewed(service, {id:'f1',memory:'## 基础信息\n\n用户出生于成都。',metadata:{kind:'fact'}}, '我出生于成都。');
    seedReviewed(service, {id:'p1',memory:'## 回答偏好\n\n用户喜欢先听核心。',metadata:{kind:'preference'}}, '我喜欢先听核心。');
    expect(await (service as any).recall("我们以前聊过什么")).toEqual({
      facts: ["## 基础信息\n\n用户出生于成都。"],
      preferences: ["## 回答偏好\n\n用户喜欢先听核心。"],
    });
  });

  it("returns title, markdown content and both timestamps without mutating old records", async () => {
    const { service } = createService({
      getAll: vi.fn(async () => ({ results: [{
        id: "m1",
        memory: "## 睡前习惯\n\n用户喜欢 **安静陪伴**。",
        createdAt: "2026-08-31T00:00:00.000Z",
        updatedAt: "2026-09-01T00:00:00.000Z",
        metadata: { source: "dream", sessionId: "call-1" },
      }] })),
    });

    expect(await service.list()).toEqual([expect.objectContaining({
      id: "m1",
      title: "睡前习惯",
      content: "用户喜欢 **安静陪伴**。",
      source: "dream",
      createdAt: "2026-08-31T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    })]);
  });

  it("stores title and markdown body together so edits are versioned by Mem0", async () => {
    const { service, mem0, cards } = createService();
    cards.set("m1", { id: "m1", memory: "## 旧标题\n\n修改前的内容。", metadata: {} });
    const updateCard = (service as any).updateCard;
    expect(updateCard).toBeTypeOf("function");
    if (!updateCard) return;

    await updateCard.call(service, "m1", { title: "新标题", content: "修改后的 **内容**。" });
    expect(mem0.update).toHaveBeenCalledWith("m1", expect.objectContaining({
      text: "## 新标题\n\n修改后的 **内容**。",
      metadata: expect.objectContaining({source:"manual-edit",sources:expect.any(Array)}),
    }));
  });

  it("exposes version history for a card only when requested", async () => {
    const { service, mem0 } = createService({
      history: vi.fn(async () => [{
        id: 2,
        action: "UPDATE",
        new_value: "## 新标题\n\n新内容",
        created_at: "2026-08-31T00:00:00.000Z",
        updated_at: "2026-09-01T00:00:00.000Z",
      }]),
    });
    const history = (service as any).history;
    expect(history).toBeTypeOf("function");
    if (!history) return;

    expect(await history.call(service, "m1")).toEqual([{
      id: "2",
      action: "update",
      at: "2026-09-01T00:00:00.000Z",
      title: "新标题",
      content: "新内容",
    }]);
    expect(mem0.history).toHaveBeenCalledWith("m1");
  });

  it("discloses both derived titles and current content for retrieved memories", async () => {
    const { service } = createService({
      search: vi.fn(async () => ({ results: [{ id:"jazz", memory: "用户喜欢爵士乐。", score:.9 }] })),
    });

    seedReviewed(service, {id:"jazz",memory:"用户喜欢爵士乐。",metadata:{kind:"preference"}}, "我喜欢爵士乐。");
    expect(await service.search("音乐")).toEqual(["【偏好】## 喜欢爵士乐\n\n用户喜欢爵士乐。"]);
  });
});
it("distinguishes an already stored explicit memory from empty extraction", async () => {
 const { service, complete } = createService();
 const card = [{kind:"preference", title:"茶饮偏好", content:"用户长期喜欢喝红茶。"}];
 complete.mockResolvedValue({provider:"mimo", text:JSON.stringify(card)});
 await service.rememberExplicitInstruction("请记住，我长期喜欢喝红茶。", "s");
 const result = await service.rememberExplicitInstruction("请记住，我长期喜欢喝红茶。", "s");
 expect((result as any).receipt).toMatchObject({ status:"existing", written:0, existing:1 });
});
it("passes all related turns to stored-rule review while keeping evidence user-only", async () => {
 const {service, complete} = createService({getAll:vi.fn(async () => ({results:[{id:"r", memory:"## 规则\n\n仅保存明确确认的长期偏好。", metadata:{kind:"rule"}}]}))});
 const turns = [{role:"user" as const,content:"我喜欢绿色茶杯。"},{role:"assistant" as const,content:"这是你长期的偏好吗？"},{role:"user" as const,content:"对，记住这个偏好。"}];
 complete.mockResolvedValueOnce({provider:"mimo", text:JSON.stringify([{kind:"preference",memory:"用户长期喜欢绿色茶杯。", evidence:["对，记住这个偏好。"],confidence:"high"}])}).mockResolvedValueOnce({provider:"mimo",text:JSON.stringify({allow:true,reason:"完整上下文中确认了茶杯偏好"})});
 await service.dreamSession("s", turns);
 const input = JSON.parse((complete.mock.calls as any)[1][0].user);
 expect(input.contextTurns).toEqual(turns);
 expect(input.evidence).toEqual(["对，记住这个偏好。"]);
});
it("reports malformed extraction as failure rather than an empty successful memory pass", async () => {
 const {service,complete} = createService();complete.mockResolvedValueOnce({provider:"mimo",text:"not-json"});
 expect(await service.rememberTurn("我喜欢红茶。", "明白了")).toMatchObject({status:"failed",failed:1});
});
it("reports ungrounded extraction as rejected instead of no eligible content", async () => {
 const {service,complete} = createService();complete.mockResolvedValueOnce({provider:"mimo",text:JSON.stringify([{kind:"preference",memory:"用户喜欢绿茶。",evidence:["助手猜测用户喜欢绿茶"],confidence:"high"}])});
 expect(await service.rememberTurn("我喜欢红茶。", "你喜欢绿茶吗")).toMatchObject({status:"rejected",rejected:1});
});
it("reuses in-flight and persisted turn receipts and limits failed recovery attempts", async () => {
 const {service,complete,mem0} = createService();
 complete.mockResolvedValue({provider:"mimo",text:JSON.stringify([{kind:"preference",memory:"用户喜欢红茶。",evidence:["我喜欢红茶。"],confidence:"high"}])});
 const input = {sessionId:"s",responseId:"receipt-id",userText:"我喜欢红茶。"};
 const [first,second] = await Promise.all([service.ensureTurnMemory(input),service.ensureTurnMemory(input)]);
 expect(first).toEqual(second);expect(first.status).toBe("written");expect(mem0.add).toHaveBeenCalledOnce();
 expect(await service.ensureTurnMemory(input)).toEqual(first);expect(complete).toHaveBeenCalledOnce();
 const broken = createService({add:vi.fn(async()=>{throw Error("disk full");})});
 broken.complete.mockResolvedValue({provider:"mimo",text:JSON.stringify([{kind:"preference",memory:"用户喜欢红茶。",evidence:["我喜欢红茶。"],confidence:"high"}])});
 for(let i=0;i<4;i++) expect((await broken.service.ensureTurnMemory(input)).status).toBe("failed");
 expect(broken.mem0.add).toHaveBeenCalledTimes(2);
 expect(JSON.parse((broken.service as any).store.getState("mem0.turn-write.v1.receipt-id"))).toMatchObject({attempts:2,receipt:{status:"failed",reasons:["disk full"]}});
});
it("does not let an unrelated earlier fact authorize the current turn acknowledgement",async()=>{
 const {service,complete,mem0}=createService();
 complete.mockResolvedValueOnce({provider:"mimo",text:JSON.stringify([{kind:"preference",memory:"用户喜欢红茶。",evidence:["我喜欢红茶。"],confidence:"high"}])});
 const result=await service.ensureTurnMemory({sessionId:"s",responseId:"focus",userText:"把我的新称呼记下。",turns:[{role:"user",content:"我喜欢红茶。"},{role:"user",content:"把我的新称呼记下。"}]});
 expect(result).toMatchObject({status:"rejected",written:0,rejected:1});expect(mem0.add).not.toHaveBeenCalled();
});
it("keeps the explicit memory-rule maintenance entry when turn receipts use current evidence",async()=>{
 const {service,complete,mem0}=createService();const userText="请记住，以后不要记录我的睡眠习惯。";
 complete.mockResolvedValueOnce({provider:"mimo",text:JSON.stringify([{kind:"rule",title:"记忆规则",content:"不要记录用户的睡眠习惯。"}])});
 expect(await service.ensureTurnMemory({sessionId:"s",responseId:"rule-change",userText})).toMatchObject({status:"written",written:1});
 expect(mem0.add).toHaveBeenCalledWith(expect.stringContaining("睡眠习惯"),expect.objectContaining({metadata:expect.objectContaining({kind:"rule",trusted:true,evidence:[userText]})}));
});
it("rejects unrelated fact cards returned while maintaining memory rules",async()=>{
 const {service,complete,mem0}=createService();complete.mockResolvedValueOnce({provider:"mimo",text:JSON.stringify([{kind:"preference",title:"茶饮偏好",content:"用户喜欢喝红茶。"}])});
 expect(await service.ensureTurnMemory({sessionId:"s",responseId:"rule-mismatch",userText:"请记住，以后不要记录我的睡眠习惯。"})).toMatchObject({status:"rejected",rejected:1,written:0});expect(mem0.add).not.toHaveBeenCalled();
});
it("does not exceed recovery budget after a crash before the second receipt was persisted",async()=>{
 const {service,complete,mem0}=createService();const input={sessionId:"s",responseId:"crashed-twice",userText:"我喜欢红茶。"};
 (service as any).store.setState("mem0.turn-write.v1.crashed-twice",JSON.stringify({input,attempts:2}));
 (service as any).store.setState("mem0.turn-write.index.v1",JSON.stringify([input.responseId]));
 await service.resumePendingTurnMemories();
 expect(await service.ensureTurnMemory(input)).toMatchObject({status:"failed",failed:1});expect(complete).not.toHaveBeenCalled();expect(mem0.add).not.toHaveBeenCalled();
});

describe('bounded complete stored-rule reads', () => {
  const candidate = {kind:'preference',title:'茶饮',content:'用户喜欢茶。'};
  const records = Array.from({length:523}, (_, i) => ({id:`anonymous-${i}`,memory:'## 匿名偏好\n\n用户喜欢阅读。',metadata:{kind:'preference'}}));
  it('accepts a complete 523-card store instead of treating card 501 as truncation', async () => {
    const getAll = vi.fn(async ({topK}:any) => ({results:records.slice(0,topK)}));
    const {service} = createService({getAll});
    expect(await (service as any).allowedByStoredRules(candidate,{})).toBe(true);
    expect(getAll.mock.calls.map(([o])=>o.topK)).toEqual([500,1000]);
    expect(getAll.mock.calls.every(([o])=>o.showExpired===true)).toBe(true);
  });
  it('reviews a legacy rule after card 501 and preserves its prohibition', async () => {
    const all = [...records, {id:'late-rule',memory:'## 记忆规则\n\n不要记录茶饮偏好。',metadata:{}}];
    const {service,complete} = createService({getAll:vi.fn(async ({topK}:any)=>({results:all.slice(0,topK)}))});
    complete.mockResolvedValue({provider:'mimo',text:JSON.stringify({allow:false,reason:'茶饮规则禁止'})});
    expect(await (service as any).allowedByStoredRules(candidate,{})).toBe(false);
    expect(JSON.parse(complete.mock.calls[0][0].user).currentRules).toEqual([expect.objectContaining({id:'late-rule'})]);
  });
  it('preserves provider UTC-day expiry while reading all rows before filtering',async()=>{
    const {service,complete}=createService({getAll:vi.fn(async()=>({results:[
      {id:'expired-provider-rule',memory:'## 记忆规则\n\n不要记录任何偏好。',metadata:{kind:'rule',expiration_date:'2000-01-01'}},
    ]}))});
    expect(await (service as any).allowedByStoredRules(candidate,{})).toBe(true);
    expect(complete).not.toHaveBeenCalled();
  });
  it.each(['missing','limit','provider'])('refuses %s reads for both rules and migration without writes',async failure=>{
    const getAll=vi.fn(async ({topK}:any)=>{
      if(failure==='provider')throw new Error('anonymous provider unavailable');
      return failure==='missing'?{}:{results:Array.from({length:topK},(_,i)=>({...records[0],id:`a-${i}`}))};
    });
    const {service,mem0,states}=createService({getAll});
    await expect((service as any).allowedByStoredRules(candidate,{})).rejects.toThrow('规则检查未完成');
    await expect(service.upgradeLegacyMemoryRecords()).rejects.toThrow();
    expect(states.size).toBe(0);
    expect(mem0.add).not.toHaveBeenCalled();expect(mem0.update).not.toHaveBeenCalled();
  });
});
