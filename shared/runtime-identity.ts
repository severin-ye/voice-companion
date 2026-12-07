import { createHash } from "node:crypto";
import { resolve } from "node:path";

export function createDataIdentity(dataDir: string): string {
  const durable = process.env.SUMOER_DATA_IDENTITY;
  if (durable !== undefined) {
    if (!/^[0-9a-f]{16}$/.test(durable)) throw new Error('正式数据身份无效');
    return durable;
  }
  const normalized = resolve(dataDir).replaceAll("\\", "/").toLocaleLowerCase("en-US");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}
