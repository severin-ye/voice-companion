import { describe, expect, it } from "vitest";
import { parseReconciliationDecision, buildReconciliationInput } from "../server/memory-reconciler.js";

const candidate = { kind: "preference" as const, title: "游戏卡组", content: "用户当前使用控制型卡组。" };
const matches = [{
  id: "memory-1",
  kind: "preference" as const,
  title: "游戏卡组",
  content: "用户以前使用快攻卡组。",
  status: "current" as const,
}];

describe("memory reconciliation decision validation", () => {
  it("accepts an automatic supersede decision only for a supplied same-kind target", () => {
    expect(parseReconciliationDecision(JSON.stringify({
      action: "supersede",
      targetId: "memory-1",
      title: "游戏卡组",
      content: "用户当前使用控制型卡组。",
      reason: "用户明确说明当前状态已经改变。",
    }), candidate, matches)).toEqual(expect.objectContaining({
      action: "supersede",
      targetId: "memory-1",
    }));
  });

  it("falls back to keeping both when the model targets an unknown memory", () => {
    expect(parseReconciliationDecision(JSON.stringify({
      action: "merge",
      targetId: "missing",
      title: "游戏卡组",
      content: "合并内容",
      reason: "模型给出了不存在的目标。",
    }), candidate, matches)).toEqual(expect.objectContaining({
      action: "keep_both",
      reason: expect.stringContaining("无效目标"),
    }));
  });

  it("keeps both when confidence is insufficient instead of deleting or overwriting", () => {
    expect(parseReconciliationDecision(JSON.stringify({
      action: "keep_both",
      title: "游戏卡组",
      content: "用户当前使用控制型卡组。",
      reason: "缺少明确时间线，无法判断是否替代。",
    }), candidate, matches)).toEqual(expect.objectContaining({ action: "keep_both" }));
  });
});


it('compact reconciliation preserves complete original source strings and metadata',()=>{
 const incoming={...candidate,metadata:{contextTurns:[{id:12,role:'user',content:'原话\n空格  与“引号”都保留。',recognition:{status:'pending'}}],sources:[{quote:'原话',original:'原话\n空格  与“引号”都保留。'}]}};
 const result=buildReconciliationInput(incoming,matches);const parsed=JSON.parse(result);
 expect(parsed.candidate).toEqual(incoming);expect(parsed.relatedExistingMemories[0].content).toBe(matches[0].content);
 expect(result.length).toBeLessThan(JSON.stringify(parsed,null,2).length);
});
