import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationStore } from "../server/store.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

describe("append-only memory reconciliation audit log", () => {
  it("persists complete decisions and returns newest entries first after reopening", () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-memory-audit-"));
    roots.push(root);
    const path = join(root, "conversations.sqlite");
    const first = new ConversationStore(path);
    first.appendMemoryReconciliationLog({
      runId: "run-1", candidateFingerprint: "fingerprint-1", candidateKind: "preference",
      candidateTitle: "游戏卡组", candidateContent: "旧卡组", matchedMemories: [],
      decision: "keep_both", reason: "信息不足", status: "applied",
    });
    first.appendMemoryReconciliationLog({
      runId: "run-2", sessionId: "call-2", candidateFingerprint: "fingerprint-2", candidateKind: "preference",
      candidateTitle: "游戏卡组", candidateContent: "新卡组", matchedMemories: [{ id: "m1" }],
      decision: "supersede", targetMemoryId: "m1", reason: "明确的新状态",
      before: { id: "m1", content: "旧卡组" }, after: { content: "新卡组" },
      resultMemoryId: "m2", status: "applied",
    });
    first.close();

    const reopened = new ConversationStore(path);
    const result = reopened.listMemoryReconciliationLogs(10);
    expect(result.total).toBe(2);
    expect(result.logs.map((log) => log.runId)).toEqual(["run-2", "run-1"]);
    expect(result.logs[0]).toEqual(expect.objectContaining({
      sessionId: "call-2",
      decision: "supersede",
      matchedMemories: [{ id: "m1" }],
      before: { id: "m1", content: "旧卡组" },
      after: { content: "新卡组" },
    }));
    expect(reopened.listMemoryReconciliationLogs(10, undefined, "call-2").logs.map((log) => log.runId)).toEqual(["run-2"]);
    expect(reopened.listMemoryReconciliationLogs(10, undefined, "call-1").logs).toEqual([]);
    reopened.close();
  });
});
