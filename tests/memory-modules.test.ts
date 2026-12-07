import { describe, expect, it, vi } from "vitest";
import { queryMemories } from "../server/memory/query.js";
import { buildDreamTranscript } from "../server/memory/dream-evidence.js";
import { parseDreamCandidateRecords, parseImportedMemoryCards, validateMemoryWrite } from "../server/memory/rules.js";
import { parseReconciliationDecision } from "../server/memory/reconciliation.js";

describe("independent memory modules", () => {
  it("distinguishes all query outcomes and retains evidence sources outside standing context", async () => {
    expect((await queryMemories(undefined, "习惯")).status).toBe("unavailable");
    expect((await queryMemories({ search: async () => ({ results: [] }) }, "习惯")).status).toBe("empty");
    expect((await queryMemories({ search: async () => { throw new Error("offline"); } }, "习惯")).status).toBe("error");
    const backend = { search: vi.fn(async () => ({ results: [
      { id: "p", memory: "用户喜欢安静陪伴。", metadata: { kind: "preference", source: "dream", sessionId: "call", evidence: ["我喜欢安静陪伴"] } },
      { id: "r", memory: "不要记录时间和天气。", metadata: { kind: "fact" } },
      { id: "h", memory: "用户以前住在成都。", metadata: { kind: "fact", status: "historical" } },
    ] })) };
    const result = await queryMemories(backend, "习惯");
    expect(result.status).toBe("ok");
    expect(result.facts).toEqual([]);
    expect(result.preferences).toHaveLength(1);
    expect(result.data.sources).toEqual([expect.objectContaining({ id: "p", source: "dream", sessionId: "call", evidence: ["我喜欢安静陪伴"] })]);
    expect((await queryMemories(backend, "习惯", 0)).status).toBe("error");
  });

  it("cancels a pending query promptly and never starts an already cancelled query", async () => {
    const backend = { search: vi.fn(() => new Promise<never>(() => {})) };
    const controller = new AbortController();
    const pending = queryMemories(backend, "习惯", 8, controller.signal);
    controller.abort();
    expect(await pending).toMatchObject({ status: "error", error: "记忆查询已取消" });
    backend.search.mockClear();
    await queryMemories(backend, "习惯", 8, controller.signal);
    expect(backend.search).not.toHaveBeenCalled();
  });

  it("never downgrades dream rules into facts and rejects unsupported commitments", () => {
    const input = ["请记住，不要记录时间和天气。", "我喜欢安静陪伴。", "请答应以后陪我散步。"];
    const raw = JSON.stringify([
      { kind: "fact", memory: "用户要求不要记录时间和天气。", evidence: [input[0]], confidence: "high" },
      { kind: "rule", memory: "用户喜欢安静陪伴。", evidence: [input[1]], confidence: "high" },
      { kind: "interaction", memory: "语音陪伴助手已经答应陪用户散步。", evidence: [input[2]], confidence: "high" },
      { kind: "preference", memory: "用户喜欢安静陪伴。", evidence: [input[1], "伪造证据"], confidence: "high" },
    ]);
    expect(parseDreamCandidateRecords(raw, input)).toEqual([
      { kind: "preference", memory: "用户喜欢安静陪伴。", evidence: [input[1]] },
    ]);
    const card = { kind: "rule" as const, title: "记忆规则", content: "不要记录时间和天气。" };
    expect(validateMemoryWrite(card, { source: "dream", trusted: false })).toBe(false);
    expect(validateMemoryWrite(card, { source: "explicit-conversation", trusted: true })).toBe(true);
    expect(parseImportedMemoryCards(JSON.stringify([{ ...card, kind: "fact" }]))[0].kind).toBe("rule");
  });

  it("keeps complete generated text while labelling unplayed speech as non-evidence", () => {
    const turns = [{ role: "assistant" as const, content: "我听见了。我答应陪你散步。", playback: { spokenPrefix: "我听见了。", interrupted: true, incomplete: true } }];
    const transcript = buildDreamTranscript(turns);
    expect(transcript).toContain("语音陪伴助手（已播放）：我听见了。");
    expect(transcript).toContain("未确认播放，不可作为已告知或已达成承诺的证据）：我答应陪你散步。");
    expect(turns[0].content).toBe("我听见了。我答应陪你散步。");
  });

  it("does not let reconciliation turn facts into rules or promises", () => {
    const candidate = { kind: "fact" as const, title: "居住城市", content: "用户住在成都。" };
    const matches = [{ ...candidate, id: "existing" }];
    for (const content of ["不要记录时间和天气。", "语音陪伴助手已经答应用户永远陪伴。"]) {
      expect(parseReconciliationDecision(JSON.stringify({ action: "merge", targetId: "existing", title: "结果", content }), candidate, matches).action).toBe("keep_both");
    }
  });
});
