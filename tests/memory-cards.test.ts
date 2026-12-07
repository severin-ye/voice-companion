import { describe, expect, it } from "vitest";
import * as memoryModule from "../server/memory.js";

describe("memory cards", () => {
  it("turns existing markdown memories into a title and markdown body", () => {
    const parse = (memoryModule as any).parseMemoryCardText;
    expect(parse).toBeTypeOf("function");
    if (!parse) return;

    expect(parse("## 睡前陪伴\n\n用户希望：\n\n- 安静陪伴\n- 十分钟后结束")).toEqual({
      title: "睡前陪伴",
      content: "用户希望：\n\n- 安静陪伴\n- 十分钟后结束",
    });
  });

  it("derives a stable title for legacy plain-text memories without changing their content", () => {
    const parse = (memoryModule as any).parseMemoryCardText;
    expect(parse).toBeTypeOf("function");
    if (!parse) return;

    expect(parse("用户不喜欢别人催他睡觉。以后应当尊重他的节奏。")).toEqual({
      title: "不喜欢别人催他睡觉",
      content: "用户不喜欢别人催他睡觉。以后应当尊重他的节奏。",
    });
  });

  it("serializes a card so the title and markdown body are both disclosed to Sumoer", () => {
    const serialize = (memoryModule as any).serializeMemoryCardText;
    expect(serialize).toBeTypeOf("function");
    if (!serialize) return;

    expect(serialize({ title: "长期兴趣", content: "用户最近开始关注 **天文学**。" }))
      .toBe("## 长期兴趣\n\n用户最近开始关注 **天文学**。");
  });
});

describe("natural-language memory import", () => {
  it("accepts multiple grounded Chinese markdown cards and rejects invalid entries", () => {
    const parse = (memoryModule as any).parseImportedMemoryCards;
    expect(parse).toBeTypeOf("function");
    if (!parse) return;

    const raw = JSON.stringify([
      { kind: "preference", title: "称呼", content: "始终称呼用户为 **用户**。" },
      { kind: "preference", title: "睡前习惯", content: "用户睡前喜欢：\n\n- 安静聊天\n- 慢慢入睡" },
      { title: "English", content: "The user likes tea." },
    ]);
    expect(parse(raw)).toEqual([
      { kind: "preference", title: "称呼", content: "始终称呼用户为 **用户**。" },
      { kind: "preference", title: "睡前习惯", content: "用户睡前喜欢：\n\n- 安静聊天\n- 慢慢入睡" },
    ]);
  });
});

describe("memory revision history", () => {
  it("returns newest versions first with their modification time and markdown content", () => {
    const normalize = (memoryModule as any).normalizeMemoryHistory;
    expect(normalize).toBeTypeOf("function");
    if (!normalize) return;

    expect(normalize([
      {
        id: 2,
        action: "UPDATE",
        previous_value: "## 旧标题\n\n旧内容",
        new_value: "## 新标题\n\n新内容 **加粗**",
        created_at: "2026-08-31T00:00:00.000Z",
        updated_at: "2026-09-01T01:02:03.000Z",
      },
      {
        id: 1,
        action: "ADD",
        previous_value: null,
        new_value: "## 旧标题\n\n旧内容",
        created_at: "2026-08-31T00:00:00.000Z",
        updated_at: null,
      },
    ])).toEqual([
      {
        id: "2",
        action: "update",
        at: "2026-09-01T01:02:03.000Z",
        title: "新标题",
        content: "新内容 **加粗**",
      },
      {
        id: "1",
        action: "create",
        at: "2026-08-31T00:00:00.000Z",
        title: "旧标题",
        content: "旧内容",
      },
    ]);
  });
});
