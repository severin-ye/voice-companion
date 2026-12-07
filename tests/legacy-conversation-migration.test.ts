import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { ConversationStore } from "../server/store.js";

describe("legacy conversation migration", () => {
  it("copies old turns into the installed database without deleting or duplicating them", () => {
    const directory = mkdtempSync(join(tmpdir(), "sumoer-history-"));
    const legacyPath = join(directory, "legacy", "conversations.db");
    const installedPath = join(directory, "installed", "conversations.db");
    const legacy = new ConversationStore(legacyPath);
    const installed = new ConversationStore(installedPath);
    try {
      legacy.appendTurn("old-session", "user", "旧问题");
      legacy.appendTurn("old-session", "assistant", "旧回答");

      const first = (installed as any).importLegacyDatabase(legacyPath);
      const second = (installed as any).importLegacyDatabase(legacyPath);

      expect(first).toEqual({ imported: 2, skipped: 0 });
      expect(second).toEqual({ imported: 0, skipped: 2 });
      expect(installed.listTurns()).toHaveLength(2);
      expect(installed.getSession("old-session")).toMatchObject({
        dreamStatus: "completed",
        endReason: "legacy",
      });
      expect(existsSync(legacyPath)).toBe(true);
    } finally {
      (legacy as any).close?.();
      (installed as any).close?.();
      if (typeof (legacy as any).close === "function" && typeof (installed as any).close === "function") {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });
});
