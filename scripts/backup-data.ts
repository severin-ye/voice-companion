import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

const [sourceArg, destinationArg] = process.argv.slice(2);
if (!sourceArg || !destinationArg || !isAbsolute(sourceArg) || !isAbsolute(destinationArg)) {
  throw new Error("用法：tsx scripts/backup-data.ts <绝对数据目录> <绝对备份目录>");
}

const sourceRoot = resolve(sourceArg);
const destinationRoot = resolve(destinationArg);
if (!existsSync(sourceRoot)) throw new Error(`数据目录不存在：${sourceRoot}`);
if (sourceRoot === destinationRoot || destinationRoot.startsWith(`${sourceRoot}\\`)) {
  throw new Error("备份目录不能等于数据目录或位于数据目录内部");
}
if (existsSync(destinationRoot)) throw new Error(`备份目录已经存在：${destinationRoot}`);

mkdirSync(destinationRoot, { recursive: true });
const manifest: Array<{ name: string; size: number; sha256: string; mode: "sqlite-online" | "copy" }> = [];
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

for (const name of readdirSync(sourceRoot)) {
  const source = join(sourceRoot, name);
  if (!statSync(source).isFile()) continue;
  if (name.endsWith("-wal") || name.endsWith("-shm")) continue;
  const destination = join(destinationRoot, basename(name));
  let mode: "sqlite-online" | "copy" = "copy";
  if (name.endsWith(".db")) {
    const database = new DatabaseSync(source, { readOnly: true });
    try {
      await backup(database, destination);
      mode = "sqlite-online";
    } finally {
      database.close();
    }
  } else {
    copyFileSync(source, destination);
  }
  manifest.push({ name, size: statSync(destination).size, sha256: digest(destination), mode });
}

writeFileSync(join(destinationRoot, "manifest.json"), JSON.stringify({
  sourceRoot,
  destinationRoot,
  createdAt: new Date().toISOString(),
  files: manifest,
}, null, 2), "utf8");

console.log(JSON.stringify({ destinationRoot, files: manifest.length }, null, 2));
