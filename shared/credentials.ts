import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export type MigratedCredentials = {
  DEEPSEEK_API_KEY: string;
  MIMO_API_KEY?: string;
  ARK_API_KEY: string;
  DOUBAO_SPEECH_API_KEY?: string;
};

function cleanValue(value: string): string {
  return value.trim().replace(/^(["'])(.*)\1$/, "$2");
}

export function parseHandoffCredentials(content: string): MigratedCredentials {
  const result: Partial<MigratedCredentials> = {};

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([^:=：]+)\s*[:=：]\s*(.+)$/);
    if (!match) continue;
    const label = match[1].trim().toLowerCase();
    const value = cleanValue(match[2]);
    if (!value || /[\r\n]/.test(value)) continue;
    if (label.includes("deepseek")) result.DEEPSEEK_API_KEY = value;
    if (label.includes("mimo")) result.MIMO_API_KEY = value;
    const isSpeechKey = /语音|speech|tts|asr/.test(label);
    if (isSpeechKey) result.DOUBAO_SPEECH_API_KEY = value;
    else if (label.includes("豆包") || label.includes("doubao")) {
      result.ARK_API_KEY = value;
    }
  }

  if (!result.DEEPSEEK_API_KEY || !result.ARK_API_KEY) {
    throw new Error("API key.md 必须包含带标签的 DeepSeek 和豆包两行凭据");
  }
  return result as MigratedCredentials;
}

export function mergeEnvFile(
  existing: string,
  updates: Record<string, string>,
): string {
  const remaining = new Map(Object.entries(updates));
  const lines = existing ? existing.replace(/\r\n/g, "\n").split("\n") : [];
  const merged = lines.map((line) => {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
    if (!match || !remaining.has(match[1])) return line;
    const value = remaining.get(match[1])!;
    remaining.delete(match[1]);
    return `${match[1]}=${value}`;
  });
  while (merged.length && !merged.at(-1)) merged.pop();
  for (const [key, value] of remaining) merged.push(`${key}=${value}`);
  return `${merged.join("\n")}\n`;
}

export function resolvePrivateEnvPath(
  env: Record<string, string | undefined>,
): string {
  if (env.SUMOER_ENV_PATH) {
    return isAbsolute(env.SUMOER_ENV_PATH)
      ? env.SUMOER_ENV_PATH
      : resolve(env.SUMOER_ENV_PATH);
  }
  if (env.USERPROFILE) {
    if (!isAbsolute(env.USERPROFILE)) throw new Error('USERPROFILE 必须是绝对路径');
    return join(env.USERPROFILE, ".sumoer-companion", ".env.local");
  }
  if (env.APPDATA) throw new Error('缺少绝对 USERPROFILE，拒绝回退到可被重定向的 AppData');
  return join(homedir(), ".config", "sumoer-companion", ".env.local");
}
