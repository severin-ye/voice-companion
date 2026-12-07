import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { ConversationStore } from "../server/store.js";
import { migrateRiskyAssistantTurns, scanRiskyAssistantTurns } from "../scripts/migrate-risky-assistant-turns.js";

const signature = "The request was rejected because it was considered high risk";

function seedPollution(databasePath: string): ConversationStore {
  const store = new ConversationStore(databasePath);
  const db = (store as any).db;
  db.prepare("INSERT INTO turns(session_id, role, content) VALUES (?, ?, ?)").run("s1", "user", signature);
  db.prepare("INSERT INTO turns(session_id, role, content) VALUES (?, ?, ?)").run("s1", "assistant", `回答。${signature}`);
  db.prepare("INSERT INTO turns(session_id, role, content) VALUES (?, ?, ?)").run("s1", "assistant", signature);
  return store;
}

describe("risk signature migration", () => {
  it("reports pollution in dry-run without changing the temporary database", async () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-risk-migration-"));
    const databasePath = join(root, "conversations.db");
    const store = seedPollution(databasePath);
    try {
      const report = await migrateRiskyAssistantTurns({ databasePath });
      expect(report).toMatchObject({ mode: "dry-run", polluted: 2, updated: 0 });
      expect(scanRiskyAssistantTurns(databasePath)).toHaveLength(2);
    } finally {
      (store as any).db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("backs up online with a manifest/hash, applies transactionally, and is idempotent", async () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-risk-migration-"));
    const databasePath = join(root, "conversations.db");
    const backupDirectory = join(root, "backup");
    const store = seedPollution(databasePath);
    try {
      const report = await migrateRiskyAssistantTurns({ databasePath, apply: true, backupDirectory });
      expect(report).toMatchObject({ mode: "apply", polluted: 2, updated: 2, backupDirectory });
      const manifest = JSON.parse(readFileSync(join(backupDirectory, "manifest.json"), "utf8"));
      expect(manifest.files[0].mode).toBe("sqlite-online");
      expect(manifest.files[0].sha256).toBe(
        createHash("sha256").update(readFileSync(join(backupDirectory, "conversations.db"))).digest("hex"),
      );
      expect(scanRiskyAssistantTurns(databasePath)).toHaveLength(0);
      const second = await migrateRiskyAssistantTurns({ databasePath, apply: true, backupDirectory: join(root, "backup-2") });
      expect(second).toMatchObject({ polluted: 0, updated: 0 });
    } finally {
      (store as any).db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires an explicit override before a future migration may access the formal data path", async () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-risk-formal-guard-"));
    const previousAppData = process.env.APPDATA;
    const databasePath = join(root, "sumoer-companion", "data", "conversations.db");
    const store = new ConversationStore(databasePath);
    process.env.APPDATA = root;
    try {
      expect(() => scanRiskyAssistantTurns(databasePath)).toThrow("禁止访问正式实例数据目录");
      expect(scanRiskyAssistantTurns(databasePath, { allowFormalData: true })).toEqual([]);
    } finally {
      if (previousAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = previousAppData;
      (store as any).db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
