import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationStore } from "../server/store.js";
import { runChatTurn, type ChatTurnResult, type ChatTurnDependencies } from "../server/chat-turn.js";

const close: Array<() => void> = [];
afterEach(() => { while (close.length) close.pop()!(); });
function setup(legacy = false) {
  const dir = mkdtempSync(join(tmpdir(), "sumoer-turn-idempotency-")); const path = join(dir, "conversation.db");
  if (legacy) {
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE turns(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP); INSERT INTO turns(session_id, role, content) VALUES ('old','user','原有历史')");
    db.close();
  }
  let store = new ConversationStore(path);
  close.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { get store() { return store; }, restart() { store.close(); store = new ConversationStore(path); } };
}
const result: ChatTurnResult = { sessionId: "s1", provider: "mimo", text: "在呢，用户。", memories: ["偏好"],
  sources: [{ title: "来源", url: "https://example.test/a" }], webSearchUsage: { toolUsage: 1, pageUsage: 2 } };

it("commits history and its receipt atomically, keeping the pre-migration history readable", () => {
  const t = setup(true);
  (t.store as any).db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON chat_turn_receipts BEGIN SELECT RAISE(ABORT, 'injected commit failure'); END");
  expect(() => t.store.commitChatTurn("r1", "hash", "请陪我", result)).toThrow("injected commit failure");
  expect(t.store.listSessionTurns("s1")).toHaveLength(0);
  expect(t.store.listSessionTurns("old")[0].content).toBe("原有历史");
  (t.store as any).db.exec("DROP TRIGGER fail_receipt");
  expect(t.store.commitChatTurn("r1", "hash", "请陪我", result)).toBe(true);
  t.restart();
  expect(t.store.commitChatTurn("r1", "hash", "请陪我", result)).toBe(false);
  expect(t.store.listSessionTurns("s1")).toHaveLength(2);
  expect(t.store.completedChatTurn("r1", "hash")).toEqual(result);
  expect(() => t.store.completedChatTurn("r1", "different")).toThrow("不同内容");
});

it("replays the completed text request after restart without a second model or memory submission", async () => {
  const t = setup();
  const dependencies: ChatTurnDependencies = {
    recall: vi.fn(async () => ({ facts: [], preferences: [] })), buildSystem: () => "人设",
    listHistory: () => [], appendTurn: (id, role, text, segments, operationId) => { t.store.appendTurn(id, role, text, segments, undefined, operationId); },
    completedTurn: (id, hash) => t.store.completedChatTurn(id, hash),
    commitTurn: (id, hash, user, reply) => t.store.commitChatTurn(id, hash, user, reply),
    openStream: vi.fn(async () => ({ provider: "mimo" as const, metadata: { sources: result.sources!, webSearchUsage: result.webSearchUsage }, deltas: (async function* () { yield result.text; })() })),
    observeTurn: vi.fn(), queueExplicitMemory: vi.fn(), saveLatency: vi.fn(),
  };
  const input = { sessionId: "s1", responseId: "r1", text: "请记住，我喜欢安静陪伴。", provider: "auto" as const, sleepMode: false, contextRounds: 50 };
  const first = await runChatTurn(input, dependencies);
  t.restart();
  const events: any[] = [];
  expect(await runChatTurn(input, dependencies, (event) => events.push(event))).toEqual(first);
  expect(dependencies.openStream).toHaveBeenCalledTimes(1);
  expect(dependencies.observeTurn).toHaveBeenCalledTimes(1);
  expect(dependencies.queueExplicitMemory).toHaveBeenCalledTimes(1);
  expect(events.at(-1)).toMatchObject({ type: "done", text: result.text, sources: result.sources });
  expect(t.store.listSessionTurns("s1")).toHaveLength(2);
  await expect(runChatTurn({ ...input, text: "别的内容" }, dependencies)).rejects.toThrow("不同内容");
});

it("cannot overwrite an interrupted voice prefix with a late full-playback commit", () => {
  const t = setup();
  t.store.appendTurn("s1", "user", "请陪我", undefined, undefined, "voice-1");
  t.store.appendTurn("s1", "assistant", "在呢", undefined, { interrupted: true, incomplete: true, spokenPrefix: "在呢" }, "voice-1");
  t.restart();
  expect(t.store.appendTurn("s1", "assistant", "在呢，用户。", undefined, undefined, "voice-1")).toBe(false);
  expect(t.store.listSessionTurns("s1")).toHaveLength(2);
  expect(t.store.listSessionTurns("s1")[1]).toMatchObject({ content: "在呢", playback: { incomplete: true } });
});
