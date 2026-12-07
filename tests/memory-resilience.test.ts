import { describe, expect, it, vi } from "vitest";
import * as memoryModule from "../server/memory.js";

describe("memory resilience", () => {
  it("recognizes explicit remember commands without treating recall questions as writes", () => {
    const detect = (memoryModule as any).isExplicitMemoryRequest;
    expect(detect).toBeTypeOf("function");
    if (!detect) return;

    expect(detect("请记住，我以后更喜欢控制型卡组。 ")).toBe(true);
    expect(detect("这件事你帮我记下来。 ")).toBe(true);
    expect(detect("你还记得我们刚才说了什么吗？")).toBe(false);
    expect(detect("我不记得这件事了。 ")).toBe(false);
  });
  it("does not block conversation when the cloud embedding model is unavailable", async () => {
    const report = vi.fn();
    const result = await memoryModule.memoryBestEffort(
      async () => {
        throw new Error("ModelNotOpen");
      },
      [],
      report,
    );

    expect(result).toEqual([]);
    expect(report).toHaveBeenCalledWith("ModelNotOpen");
  });
});

describe("background memory writes", () => {
  it("starts the write without making the caller await completion", async () => {
    let started = false;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });

    const result = (memoryModule as any).startBackgroundMemoryWrite(async () => {
      started = true;
      await pending;
    });

    expect(result).toBeUndefined();
    await vi.waitFor(() => expect(started).toBe(true));
    release();
  });
});

describe("long-term memory selection", () => {
  it("separates facts, preferences and memory rules without treating every like as the same kind", () => {
    const classify = (memoryModule as any).classifyMemoryKind;

    expect(classify({ title: "基础信息", content: "用户出生于 2004 年 2 月 1 日。" })).toBe("fact");
    expect(classify({ title: "游戏兴趣", content: "用户喜欢三角洲行动。" })).toBe("preference");
    expect(classify({ title: "不要擅自写入长期记忆", content: "时间、天气和一次性问题不要写入。" })).toBe("rule");
  });

  it("keeps durable sentences that merely contain words such as news or time", () => {
    expect((memoryModule as any).shouldConsiderLongTermMemory("请记住，我长期关注科技新闻。"))
      .toBe(true);
    expect((memoryModule as any).shouldConsiderLongTermMemory("我喜欢研究时间管理方法。"))
      .toBe(true);
    expect((memoryModule as any).shouldConsiderLongTermMemory("请记住，今天是星期二。"))
      .toBe(false);
  });

  it("orders memories from newest to oldest while keeping equal dates stable", () => {
    const memories = [
      { id: "old", memory: "旧记忆", createdAt: "2026-08-01T00:00:00.000Z" },
      { id: "unknown", memory: "无时间记忆" },
      { id: "new-a", memory: "新记忆甲", createdAt: "2026-08-31T00:00:00.000Z" },
      { id: "new-b", memory: "新记忆乙", createdAt: "2026-08-31T00:00:00.000Z" },
      { id: "updated", memory: "刚改过的旧记忆", createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z" },
    ];

    expect((memoryModule as any).sortMemoriesNewestFirst(memories).map((item: any) => item.id))
      .toEqual(["updated", "new-a", "new-b", "old", "unknown"]);
    expect(memories.map((item) => item.id)).toEqual(["old", "unknown", "new-a", "new-b", "updated"]);
  });

  it("rejects transient questions such as time and weather", () => {
    expect((memoryModule as any).shouldConsiderLongTermMemory("现在几点了？")).toBe(false);
    expect((memoryModule as any).shouldConsiderLongTermMemory("明天会下雨吗？")).toBe(false);
  });

  it("keeps explicit durable preferences and only accepts Chinese summaries", () => {
    expect((memoryModule as any).shouldConsiderLongTermMemory("请记住，我不喜欢别人催我睡觉。"))
      .toBe(true);
    expect((memoryModule as any).isChineseMemoryCandidate("用户不喜欢别人催他睡觉。"))
      .toBe(true);
    expect((memoryModule as any).isChineseMemoryCandidate("The user dislikes being told to sleep."))
      .toBe(false);
  });

  it("parses only valid Chinese candidates from model JSON", () => {
    expect((memoryModule as any).parseChineseMemoryCandidates(
      '```json\n["用户喜欢睡前听轻柔的故事。", "The user likes tea.", "现在是晚上九点。"]\n```',
    )).toEqual(["用户喜欢睡前听轻柔的故事。"]);
  });

  it("only accepts dream memories grounded by an exact high-confidence user quote", () => {
    const raw = JSON.stringify([
      {
        memory: "用户开始对天文学产生持续兴趣。",
        evidence: ["我最近开始对天文学很感兴趣"],
        confidence: "high",
      },
      {
        memory: "用户喜欢爵士乐。",
        evidence: ["你应该会喜欢爵士乐"],
        confidence: "high",
      },
      {
        memory: "用户现在想知道时间。",
        evidence: ["现在几点"],
        confidence: "high",
      },
    ]);

    expect((memoryModule as any).parseDreamCandidates(raw, [
      "我最近开始对天文学很感兴趣",
      "现在几点",
    ])).toEqual(["用户开始对天文学产生持续兴趣。"]);
    expect((memoryModule as any).parseDreamCandidateRecords(raw, [
      "我最近开始对天文学很感兴趣",
      "现在几点",
    ])).toEqual([{ memory: "用户开始对天文学产生持续兴趣。", evidence: ["我最近开始对天文学很感兴趣"], kind: "preference" }]);
  });

  it("marks old duplicate, English and transient memories for manual review", () => {
    const result = memoryModule.annotateMemoryIssues([
      { id: "new", memory: "用户喜欢爵士乐。", createdAt: "2026-09-01T00:00:00Z" },
      { id: "old", memory: "用户喜欢爵士乐", createdAt: "2026-08-01T00:00:00Z" },
      { id: "english", memory: "The user likes jazz.", createdAt: "2026-07-01T00:00:00Z" },
      { id: "time", memory: "用户询问当前时间。", createdAt: "2026-06-01T00:00:00Z" },
      { id: "long", memory: `## 长期项目\n\n${"用户正在持续推进这个项目，并希望墨儿记住重要背景。".repeat(10)}`, createdAt: "2026-05-01T00:00:00Z" },
    ]);
    expect(result.find((item) => item.id === "new")?.issues).toContain("duplicate");
    expect(result.find((item) => item.id === "old")?.issues).toBeUndefined();
    expect(result.find((item) => item.id === "english")?.issues).toContain("nonChinese");
    expect(result.find((item) => item.id === "time")?.issues).toContain("transient");
    expect(result.find((item) => item.id === "long")?.issues).toBeUndefined();
  });

  it("only plans an automatic merge for byte-identical content with matching source and history", () => {
    const plan = (memoryModule as any).planExactDuplicateMerge;
    const memories = [
      { id: "old", memory: "## 兴趣\n\n用户喜欢历史。", source: "handoff-seed", createdAt: "2026-08-01T00:00:00Z" },
      { id: "new", memory: "## 兴趣\n\n用户喜欢历史。", source: "handoff-seed", createdAt: "2026-09-01T00:00:00Z" },
      { id: "similar", memory: "## 兴趣\n\n用户很喜欢历史。", source: "handoff-seed", createdAt: "2026-09-01T00:00:01Z" },
      { id: "other-source", memory: "## 兴趣\n\n用户喜欢历史。", source: "dream", createdAt: "2026-09-01T00:00:02Z" },
    ];

    expect(plan(memories)).toEqual([{
      keepId: "old",
      removeIds: ["new"],
      memory: "## 兴趣\n\n用户喜欢历史。",
    }]);
  });
});
