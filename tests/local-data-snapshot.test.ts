import { describe, expect, it } from "vitest";
import type { MemoryItem, Message } from "../src/lib/api.js";
import { createLocalDataSnapshot } from "../src/lib/local-data-snapshot.js";

class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

describe("last known local data snapshot", () => {
  it("restores history and memories while the core service is temporarily unavailable", () => {
    const snapshot = createLocalDataSnapshot(new MemoryStorage());
    const turns: Message[] = [{ id: 7, role: "user", content: "还记得吗", createdAt: "2026-09-01T00:00:00Z" }];
    const memories: MemoryItem[] = [{ id: "m1", memory: "用户有一只金丝熊叫醒醒", source: "conversation", createdAt: "2026-09-01T00:00:00Z" }];

    snapshot.saveHistory(turns, "formal-data");
    snapshot.saveMemories(memories, "formal-data");

    expect(snapshot.load()).toEqual({ version: 2, dataIdentity: "formal-data", turns, memories });
  });

  it("ignores a corrupted snapshot instead of hiding the application", () => {
    const storage = new MemoryStorage();
    storage.setItem("sumoer:last-known-data:v2", "not-json");
    expect(createLocalDataSnapshot(storage).load()).toEqual({ version: 2, turns: [], memories: [] });
  });

  it("keeps the v0.2.1 offline snapshot visible during the first upgraded launch", () => {
    const storage = new MemoryStorage();
    const turns: Message[] = [{ id: 1, role: "assistant", content: "旧版本仍记得" }];
    storage.setItem("sumoer:last-known-data:v1", JSON.stringify({ version: 1, turns, memories: [] }));
    expect(createLocalDataSnapshot(storage).load()).toEqual({ version: 2, turns, memories: [] });
  });
});
