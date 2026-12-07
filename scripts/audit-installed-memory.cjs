const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const outputPath = process.argv[2];
if (!outputPath) throw new Error("Missing output path");

const { resolveFormalUserDataDir } = require('../desktop/formal-data-root.cjs');
const dataDir = join(resolveFormalUserDataDir(), "data");
const databaseNames = ["mem0-history.db", "mem0-vectors.db", "mem0-vectors_entities.db"];

const databases = databaseNames.map((name) => {
  const path = join(dataDir, name);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db.prepare(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
    ).all().map(({ name: tableName }) => {
      const safeName = String(tableName).replaceAll('"', '""');
      return {
        name: tableName,
        count: Number(db.prepare(`select count(*) as count from "${safeName}"`).get().count),
      };
    });
    const identities = name.includes("vectors")
      ? db.prepare("select payload from vectors").all().reduce((summary, row) => {
          try {
            const payload = JSON.parse(String(row.payload || "{}"));
            const identity = `${payload.user_id || ""}/${payload.agent_id || ""}`;
            summary[identity] = (summary[identity] || 0) + 1;
          } catch {}
          return summary;
        }, {})
      : undefined;
    return { name, path, tables, identities };
  } finally {
    db.close();
  }
});

writeFileSync(outputPath, JSON.stringify({ dataDir, databases }, null, 2), "utf8");
