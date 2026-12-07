import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from 'node:path';
// Development is opt-in to a controlled copy. Loading formal credentials must
// never silently turn cwd/data into another user conversation store.
if (!process.env.SUMOER_DATA_DIR || !isAbsolute(process.env.SUMOER_DATA_DIR) ||
    !process.env.SUMOER_ENV_PATH || !isAbsolute(process.env.SUMOER_ENV_PATH) ||
    resolve(process.env.SUMOER_DATA_DIR).toLowerCase() === resolve(process.env.USERPROFILE || '.', '.sumoer-companion/data').toLowerCase()) {
  throw new Error('开发服务必须显式指定独立副本的绝对数据目录与配置路径');
}
process.env.SUMOER_PORT ||= "8788";
process.env.SUMOER_RUNTIME_MODE ||= "development";
process.env.SUMOER_ACCESS_TOKEN ||= randomUUID();
mkdirSync(".runtime", { recursive: true });
writeFileSync(".runtime/development-access.json", JSON.stringify({ accessToken: process.env.SUMOER_ACCESS_TOKEN, port: process.env.SUMOER_PORT }), { mode: 0o600 });
await import("../server/index.js");
