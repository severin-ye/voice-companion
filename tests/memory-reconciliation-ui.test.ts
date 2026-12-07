import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("memory reconciliation audit UI", () => {
  it("exposes the append-only log endpoint and a visible memory-page entry", () => {
    const server = readFileSync(new URL("../server/index.ts", import.meta.url), "utf8");
    const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(server).toContain('app.get("/api/memory-reconciliation/logs"');
    expect(app).toContain("记忆整理 Agent 日志");
    expect(app).toContain("日志只追加");
    expect(app).toContain("改动前后原始记录");
    expect(app).toContain("查看本次记忆改动");
    expect(app).toContain("旧梦发生时还没有记录逐条关联");
    expect(app).toContain("按最后修改时间排列");
  });
});
