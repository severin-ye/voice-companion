import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);
const { createVersionedDataBackup } = require("../desktop/data-backup.cjs") as {
  createVersionedDataBackup: (dataDir: string, backupRoot: string, version: string) => {
    created: boolean;
    destination?: string;
    files: Array<{ name: string; sha256: string }>;
  };
};

describe("versioned formal data backup", () => {
  it("rejects a damaged database without replacing its bytes or publishing a backup manifest", () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-corrupt-"));
    const data = join(root, 'data');
    require('node:fs').mkdirSync(data);
    const file = join(data, 'conversations.db');
    writeFileSync(file, 'damaged database');
    try {
      expect(() => createVersionedDataBackup(data, join(root, 'backup'), 'test')).toThrow('完整性检查失败');
      expect(readFileSync(file, 'utf8')).toBe('damaged database');
      expect(existsSync(join(root, 'backup', 'before-test', 'manifest.json'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("copies only protected data before a version first opens SQLite and writes hashes", () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-backup-"));
    const data = join(root, "data");
    const backups = join(root, "backups");
    require("node:fs").mkdirSync(data);
    const db = new DatabaseSync(join(data, "conversations.db"));
    db.exec("CREATE TABLE sentinel (value TEXT); INSERT INTO sentinel VALUES ('conversation-sentinel')");
    db.close();
    writeFileSync(join(data, "persona.md"), "persona-sentinel");
    writeFileSync(join(data, "server.log"), "not-protected");
    try {
      const first = createVersionedDataBackup(data, backups, "0.2.1-1");
      expect(first.created).toBe(true);
      expect(first.files.map((item) => item.name).sort()).toEqual(["conversations.db", "persona.md"]);
      const restored = new DatabaseSync(join(first.destination!, "conversations.db"), { readOnly: true });
      expect(restored.prepare("SELECT value FROM sentinel").get()?.value).toBe("conversation-sentinel");
      restored.close();
      expect(existsSync(join(first.destination!, "server.log"))).toBe(false);
      expect(JSON.parse(readFileSync(join(first.destination!, "manifest.json"), "utf8")).files[0].sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(createVersionedDataBackup(data, backups, "0.2.1-1").created).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
