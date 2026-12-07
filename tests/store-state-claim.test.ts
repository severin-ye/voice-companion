import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationStore } from "../server/store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("persistent memory fingerprint claims", () => {
  it("allows only one process to claim the same fingerprint and can release a failed claim", () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-memory-claim-"));
    roots.push(root);
    const path = join(root, "conversations.db");
    const first = new ConversationStore(path);
    const second = new ConversationStore(path);
    try {
      expect(first.claimState("mem0.card.fingerprint.abc", "abc")).toBe(true);
      expect(second.claimState("mem0.card.fingerprint.abc", "abc")).toBe(false);
      first.clearState("mem0.card.fingerprint.abc", "wrong-value");
      expect(second.claimState("mem0.card.fingerprint.abc", "abc")).toBe(false);
      first.clearState("mem0.card.fingerprint.abc", "abc");
      expect(second.claimState("mem0.card.fingerprint.abc", "abc")).toBe(true);
    } finally {
      first.close();
      second.close();
    }
  });
});
