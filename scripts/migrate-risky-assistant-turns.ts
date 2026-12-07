import { createHash } from "node:crypto";
import { backup, DatabaseSync } from "node:sqlite";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import {
  RISK_OUTPUT_FALLBACK,
  sanitizeAssistantText,
} from "../shared/risk-output-filter.js";

export type RiskMigrationRecord = {
  id: number;
  sessionId: string;
  before: string;
  after: string;
  createdAt: string;
};

export type RiskMigrationReport = {
  mode: "dry-run" | "apply";
  databasePath: string;
  polluted: number;
  updated: number;
  records: RiskMigrationRecord[];
  backupDirectory?: string;
};

function rejectFormalDataPath(databasePath: string, allowFormalData = false): void {
  if (allowFormalData) return;
  const roots = [
    process.env.USERPROFILE && resolve(process.env.USERPROFILE, '.sumoer-companion'),
    process.env.APPDATA && resolve(process.env.APPDATA, 'sumoer-companion'),
  ].filter((root): root is string => Boolean(root));
  for (const formalRoot of roots) {
    const pathFromFormal = relative(formalRoot, databasePath);
    if (pathFromFormal === "" || (!pathFromFormal.startsWith("..") && !isAbsolute(pathFromFormal))) {
      throw new Error("禁止访问正式实例数据目录");
    }
  }
}

function assertDatabasePath(databasePath: string, allowFormalData = false): string {
  if (!isAbsolute(databasePath)) throw new Error("数据库路径必须是绝对路径");
  const normalized = resolve(databasePath);
  rejectFormalDataPath(normalized, allowFormalData);
  if (!existsSync(normalized) || !statSync(normalized).isFile()) {
    throw new Error(`数据库不存在：${normalized}`);
  }
  return normalized;
}

export function scanRiskyAssistantTurns(
  databasePath: string,
  options: { allowFormalData?: boolean } = {},
): RiskMigrationRecord[] {
  const normalizedPath = assertDatabasePath(databasePath, options.allowFormalData);
  const database = new DatabaseSync(normalizedPath, { readOnly: true });
  try {
    const rows = database.prepare(`
      SELECT id, session_id, role, content, created_at
      FROM turns WHERE role = 'assistant' ORDER BY id
    `).all() as Array<Record<string, unknown>>;
    return rows.flatMap((row) => {
      const before = String(row.content);
      const after = sanitizeAssistantText(before);
      return before === after ? [] : [{
        id: Number(row.id),
        sessionId: String(row.session_id),
        before,
        after,
        createdAt: String(row.created_at),
      }];
    });
  } finally {
    database.close();
  }
}

async function createOnlineSqliteBackup(
  databasePath: string,
  backupDirectory: string,
  allowFormalData = false,
): Promise<void> {
  if (!isAbsolute(backupDirectory)) throw new Error("备份目录必须是绝对路径");
  const destinationRoot = resolve(backupDirectory);
  rejectFormalDataPath(destinationRoot, allowFormalData);
  if (resolve(databasePath) === destinationRoot) throw new Error("备份目录不能是数据库文件");
  if (existsSync(destinationRoot) && readdirSync(destinationRoot).length > 0) {
    throw new Error(`备份目录必须为空：${destinationRoot}`);
  }
  mkdirSync(destinationRoot, { recursive: true });
  const destination = resolve(destinationRoot, basename(databasePath));
  const source = new DatabaseSync(databasePath, { readOnly: true });
  try {
    await backup(source, destination);
  } finally {
    source.close();
  }
  const sha256 = createHash("sha256").update(readFileSync(destination)).digest("hex");
  writeFileSync(resolve(destinationRoot, "manifest.json"), JSON.stringify({
    sourceRoot: dirname(databasePath),
    destinationRoot,
    createdAt: new Date().toISOString(),
    files: [{
      name: basename(databasePath),
      size: statSync(destination).size,
      sha256,
      mode: "sqlite-online",
    }],
  }, null, 2), "utf8");
}

export async function migrateRiskyAssistantTurns(input: {
  databasePath: string;
  apply?: boolean;
  backupDirectory?: string;
  allowFormalData?: boolean;
}): Promise<RiskMigrationReport> {
  const databasePath = assertDatabasePath(input.databasePath, input.allowFormalData);
  const records = scanRiskyAssistantTurns(databasePath, { allowFormalData: input.allowFormalData });
  if (!input.apply) {
    return { mode: "dry-run", databasePath, polluted: records.length, updated: 0, records };
  }

  const backupDirectory = input.backupDirectory
    ? resolve(input.backupDirectory)
    : resolve(dirname(databasePath), `risk-signature-backup-${Date.now()}`);
  await createOnlineSqliteBackup(databasePath, backupDirectory, input.allowFormalData);

  const database = new DatabaseSync(databasePath);
  try {
    database.exec("BEGIN IMMEDIATE");
    try {
      const update = database.prepare(
        "UPDATE turns SET content = ? WHERE id = ? AND role = 'assistant'",
      );
      for (const record of records) update.run(record.after, record.id);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.close();
  }
  return {
    mode: "apply",
    databasePath,
    polluted: records.length,
    updated: records.length,
    records,
    backupDirectory,
  };
}

function parseCli(argv: string[]): {
  databasePath: string;
  apply: boolean;
  backupDirectory?: string;
  allowFormalData: boolean;
} {
  const databasePath = argv.find((arg) => !arg.startsWith("--"));
  if (!databasePath) throw new Error("用法：tsx scripts/migrate-risky-assistant-turns.ts <绝对数据库路径> [--apply] [--backup-dir <绝对目录>] [--allow-formal-data]");
  const apply = argv.includes("--apply");
  const backupIndex = argv.indexOf("--backup-dir");
  const backupDirectory = backupIndex >= 0 ? argv[backupIndex + 1] : undefined;
  if (backupIndex >= 0 && (!backupDirectory || backupDirectory.startsWith("--"))) {
    throw new Error("--backup-dir 必须提供目录");
  }
  return { databasePath, apply, backupDirectory, allowFormalData: argv.includes("--allow-formal-data") };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  migrateRiskyAssistantTurns(parseCli(process.argv.slice(2)))
    .then((report) => console.log(JSON.stringify({
      ...report,
      fallback: RISK_OUTPUT_FALLBACK,
    }, null, 2)))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
