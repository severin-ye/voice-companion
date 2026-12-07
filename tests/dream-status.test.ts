import { describe, expect, it } from "vitest";
import { activeDream, dreamStatusLabel } from "../src/lib/dream-status.js";

describe("dream status presentation", () => {
  it("only calls real processing '正在做梦中' and keeps queued work distinct", () => {
    expect(dreamStatusLabel({ dreamStatus: "pending", currentDetail: "等待整理" })).toBe("等待做梦");
    expect(dreamStatusLabel({ dreamStatus: "processing", currentDetail: "正在复盘" })).toBe("正在做梦中");
    expect(dreamStatusLabel({ dreamStatus: "completed", currentDetail: "已完成" })).toBe("做梦完成");
  });

  it("selects the currently processing task before queued history", () => {
    expect(activeDream([
      { sessionId: "queued", dreamStatus: "pending" },
      { sessionId: "processing", dreamStatus: "processing" },
    ])?.sessionId).toBe("processing");
  });
});
