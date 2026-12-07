import { describe, expect, it } from "vitest";
import {
  AssistantContentStream,
  assistantSegmentsToDisplayText,
  assistantSegmentsToModelText,
  assistantSegmentsToSpokenText,
  assistantTurnToModelText,
  parseAssistantContent,
  sanitizeLegacyAssistantHistory,
} from "../shared/assistant-content.js";

describe("assistant content layers", () => {
  it("separates speech, readable actions, and visible but silent voice cues", () => {
    const segments = parseAssistantContent(
      "<action>往用户怀里缩了缩</action><voice>声音放轻了一些</voice>用户，我在呢。",
    );

    expect(segments).toEqual([
      { kind: "action", text: "往用户怀里缩了缩" },
      { kind: "voice", text: "声音放轻了一些" },
      { kind: "speech", text: "用户，我在呢。" },
    ]);
    expect(assistantSegmentsToDisplayText(segments)).toBe(
      "（往用户怀里缩了缩）（声音放轻了一些）用户，我在呢。",
    );
    expect(assistantSegmentsToSpokenText(segments)).toBe(
      "（往用户怀里缩了缩）用户，我在呢。",
    );
    expect(assistantSegmentsToModelText(segments)).toBe(
      "<action>往用户怀里缩了缩</action>用户，我在呢。",
    );
  });

  it("suppresses repeated voice directions inside one reply", () => {
    const segments = parseAssistantContent(
      "<voice>声音更软了些</voice>第一句。<voice> 声音更软了些 </voice>第二句。",
    );

    expect(segments.filter((segment) => segment.kind === "voice")).toEqual([
      { kind: "voice", text: "声音更软了些" },
    ]);
  });

  it("parses markers split across arbitrary stream chunks without exposing markup", () => {
    const stream = new AssistantContentStream();
    const output = [
      ...stream.push("<act"),
      ...stream.push("ion>靠近用户</acti"),
      ...stream.push("on><voice>轻声</voice>在呢。"),
      ...stream.finish(),
    ];

    expect(output).toEqual([
      { kind: "action", text: "靠近用户" },
      { kind: "voice", text: "轻声" },
      { kind: "speech", text: "在呢。" },
    ]);
    expect(assistantSegmentsToDisplayText(output)).not.toContain("<action>");
  });

  it("keeps unmarked legacy parentheses visible but excludes them from speech", () => {
    const segments = parseAssistantContent("（声音更软了些）用户，我听着。", { legacy: true });

    expect(assistantSegmentsToDisplayText(segments)).toBe("（声音更软了些）用户，我听着。");
    expect(assistantSegmentsToSpokenText(segments)).toBe("用户，我听着。");
  });

  it("removes legacy parenthetical templates before sending old turns back to the model", () => {
    expect(sanitizeLegacyAssistantHistory(
      "（顿了顿，声音更软了些，带着一丝依赖）\n\n用户，我记住了。",
    )).toBe("用户，我记住了。");
  });

  it("uses structured actions but omits voice cues when rebuilding model history", () => {
    expect(assistantTurnToModelText(
      "（靠近用户）（声音放轻）在呢。",
      [
        { kind: "action", text: "靠近用户" },
        { kind: "voice", text: "声音放轻" },
        { kind: "speech", text: "在呢。" },
      ],
    )).toBe("<action>靠近用户</action>在呢。");
    expect(assistantTurnToModelText("（声音放轻）在呢。")).toBe("在呢。");
  });

  it("retains unplayed text after the interruption boundary for the next turn", () => {
    expect(assistantTurnToModelText("今天天气很好", undefined, {
      interrupted: true,
      incomplete: true,
      spokenPrefix: "今天天气",
    })).toBe("今天天气\n[用户在此打断；以下为已生成但未播给用户的内容（播放位置为估计）]\n很好");
  });

  it("marks the entire reply unplayed when no playback was reported", () => {
    expect(assistantTurnToModelText("今天天气很好", undefined, {
      interrupted: true, incomplete: true, spokenPrefix: "",
    })).toBe("\n[用户在此打断；以下为已生成但未播给用户的内容（播放位置为估计）]\n今天天气很好");
  });

  it("aligns the boundary with structured actions and silent voice cues", () => {
    const text = "<voice>轻声</voice><action>微笑</action>今天天气很好";
    expect(assistantTurnToModelText(text, parseAssistantContent(text), {
      interrupted: true, incomplete: true, spokenPrefix: "（微笑）今天天气",
    })).toBe("<action>微笑</action>今天天气\n[用户在此打断；以下为已生成但未播给用户的内容（播放位置为估计）]\n很好");
  });

  it("preserves whitespace and Unicode while matching trimmed TTS sentences", () => {
    expect(assistantTurnToModelText("你好。  😀天气很好", undefined, {
      interrupted: true, incomplete: true, spokenPrefix: "你好。😀天气",
    })).toBe("你好。  😀天气\n[用户在此打断；以下为已生成但未播给用户的内容（播放位置为估计）]\n很好");
  });

  it("retains full text and reports an unknown boundary when a legacy prefix cannot align", () => {
    const result = assistantTurnToModelText("今天天气很好", undefined, {
      interrupted: true, incomplete: true, spokenPrefix: "旧前缀",
    });
    expect(result).toContain("无法对齐分隔位置");
    expect(result).toContain("旧前缀");
    expect(result.endsWith("今天天气很好")).toBe(true);
  });
});
