import { describe, expect, it } from "vitest";
import { parsePersonaCards, serializePersonaCards } from "../shared/persona-cards.js";

const PERSONA = `语音陪伴助手｜角色设定
========

一、基本身份
------

名字：语音陪伴助手。

二、外在形象
------

### 发型

长发。

### 衣服

宋制衣裙。

## 三、记忆原则

只记长期有效的事情。

# 核心人格总结
------

温柔但诚实。`;

describe("persona cards", () => {
  it("splits only top-level sections and keeps subsections in their card body", () => {
    const document = parsePersonaCards(PERSONA);
    expect(document.preamble).toContain("语音陪伴助手｜角色设定");
    expect(document.cards.map((card) => card.title)).toEqual([
      "基本身份",
      "外在形象",
      "记忆原则",
      "核心人格总结",
    ]);
    expect(document.cards[1].body).toContain("### 发型");
    expect(document.cards[1].body).toContain("### 衣服");
  });

  it("renumbers reordered cards while preserving every body", () => {
    const document = parsePersonaCards(PERSONA);
    document.cards = [document.cards[2], document.cards[0], document.cards[1], document.cards[3]];

    const markdown = serializePersonaCards(document);

    expect(markdown).toContain("一、记忆原则");
    expect(markdown).toContain("二、基本身份");
    expect(markdown).toContain("三、外在形象");
    expect(markdown).toContain("四、核心人格总结");
    expect(markdown).toContain("长发。");
    expect(markdown).toContain("温柔但诚实。");
  });

  it("rejects empty cards instead of erasing part of the persona", () => {
    const document = parsePersonaCards(PERSONA);
    document.cards[0].body = "   ";
    expect(() => serializePersonaCards(document)).toThrow("人设卡片正文不能为空");
  });
});
