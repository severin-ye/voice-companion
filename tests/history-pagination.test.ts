import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { ConversationStore } from "../server/store.js";

describe("complete history pagination", () => {
  it("loads every stored turn without the old 100 or 500 turn ceiling", () => {
    const directory = mkdtempSync(join(tmpdir(), "sumoer-history-page-"));
    const store = new ConversationStore(join(directory, "conversations.db"));
    try {
      for (let index = 0; index < 620; index += 1) {
        store.appendTurn(`session-${Math.floor(index / 2)}`, index % 2 ? "assistant" : "user", `内容 ${index}`);
      }
      const newest = store.listTurnsPage(200);
      const middle = store.listTurnsPage(200, newest[0].id);
      const oldest = store.listTurnsPage(300, middle[0].id);
      expect(store.countTurns()).toBe(620);
      expect([...oldest, ...middle, ...newest].map((turn) => turn.id)).toEqual(
        Array.from({ length: 620 }, (_, index) => index + 1),
      );
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);
});
