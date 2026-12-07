import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  mergeEnvFile,
  parseHandoffCredentials,
  resolvePrivateEnvPath,
} from "../shared/credentials.js";

const root = resolve(import.meta.dirname, "..");
const sourcePath = join(root, "API key.md");
if (!existsSync(sourcePath)) throw new Error(`找不到交接凭据：${sourcePath}`);

const credentials = parseHandoffCredentials(readFileSync(sourcePath, "utf8"));
const destinationPath = resolvePrivateEnvPath(process.env);
const existing = existsSync(destinationPath)
  ? readFileSync(destinationPath, "utf8")
  : "";
const output = mergeEnvFile(existing, {
  ...credentials,
  ARK_BASE_URL: "https://ark.cn-beijing.volces.com/api/v3",
  ARK_EMBEDDING_MODEL: "doubao-embedding-vision-251215",
  ARK_EMBEDDING_DIMS: "2048",
  DOUBAO_ASR_RESOURCE_ID: "volc.seedasr.sauc.duration",
  DOUBAO_TTS_RESOURCE_ID: "seed-tts-2.0",
  DOUBAO_TTS_SPEAKER: "zh_female_xiaohe_uranus_bigtts",
  DEEPSEEK_BASE_URL: "https://api.deepseek.com",
  DEEPSEEK_MODEL: "deepseek-flash",
});

mkdirSync(dirname(destinationPath), { recursive: true });
writeFileSync(destinationPath, output, { encoding: "utf8", mode: 0o600 });
console.log(`凭据已迁移到：${destinationPath}`);
console.log("运行时不会读取 API key.md。");
