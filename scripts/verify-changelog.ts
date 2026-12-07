import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertStandardVersion } from "./release-manifest.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
let version: string;
try {
  version = assertStandardVersion(pkg.version);
} catch (error) {
  console.error(`发布已阻止：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
const heading = `## ${version}`;

if (
  !changelog
    .split(/\r?\n/u)
    .some((line) => line.trim() === heading || line.trim().startsWith(`${heading} - `))
) {
  console.error(`发布已阻止：CHANGELOG.md 缺少当前版本标题“${heading}”。`);
  process.exit(1);
}

console.log(`更新日志已确认：${heading}`);
