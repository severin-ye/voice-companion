import { createHash } from "node:crypto";

export function createSeedFingerprint(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function shouldImportSeed(
  importedFingerprint: string | undefined,
  currentFingerprint: string,
): boolean {
  return importedFingerprint !== currentFingerprint;
}
