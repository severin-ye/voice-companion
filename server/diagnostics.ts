import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { normalizeDiagnostic } from "../shared/diagnostics.js";

const FILE = "diagnostics.jsonl";
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;
const MAX_QUEUE = 256;
const RATE_LIMIT = 200;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
type Options = { maxBytes?: number; maxFiles?: number; version?: string };

function clampPositive(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && value! > 0 ? Math.floor(value!) : fallback;
}

export function createDiagnosticLogger(directory: string, options: Options = {}) {
  const root = resolve(directory);
  const maxBytes = clampPositive(options.maxBytes, DEFAULT_MAX_BYTES);
  const maxFiles = Math.max(1, Math.min(32, clampPositive(options.maxFiles, DEFAULT_MAX_FILES)));
  const configuredVersion = options.version || process.env.SUMOER_APP_VERSION;
  const version = typeof configuredVersion === "string" && SEMVER.test(configuredVersion) ? configuredVersion : "0.0.0";
  let queue: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let windowStart = 0;
  let windowCount = 0;

  const rotate = () => {
    // Rotation errors abort this flush; never append beyond the size limit on failure.
    if (maxFiles === 1) { rmSync(join(root, FILE), { force: true }); return; }
    rmSync(join(root, `${FILE}.${maxFiles - 1}`), { force: true });
    for (let index = maxFiles - 2; index >= 1; index -= 1) {
      const source = join(root, `${FILE}.${index}`);
      if (existsSync(source)) renameSync(source, join(root, `${FILE}.${index + 1}`));
    }
    renameSync(join(root, FILE), join(root, `${FILE}.1`));
  };
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (!queue.length) return;
    const lines = queue.splice(0);
    try {
      mkdirSync(root, { recursive: true });
      for (const line of lines) {
        const current = existsSync(join(root, FILE)) ? statSync(join(root, FILE)).size : 0;
        const bytes = Buffer.byteLength(line, "utf8");
        if (bytes > maxBytes) continue;
        if (current > 0 && current + bytes > maxBytes) rotate();
        appendFileSync(join(root, FILE), line, "utf8");
      }
    } catch { /* diagnostics must never affect business */ }
  };
  const schedule = () => {
    if (!timer) { timer = setTimeout(flush, 500); timer.unref?.(); }
  };
  const log = (event: string, fields?: Record<string, unknown>) => {
    const normalized = normalizeDiagnostic({ event, fields });
    if (!normalized || queue.length >= MAX_QUEUE) return;
    const now = Date.now();
    if (now - windowStart >= 1000) { windowStart = now; windowCount = 0; }
    if (windowCount >= RATE_LIMIT) return;
    windowCount += 1;
    queue.push(`${JSON.stringify({ timestamp: new Date(now).toISOString(), schemaVersion: 1, version, event: normalized.event, fields: normalized.fields })}\n`);
    schedule();
  };
  return { log, flush };
}

let singleton: ReturnType<typeof createDiagnosticLogger> | undefined;
function getDiagnosticLogger() {
  const directory = process.env.SUMOER_DIAGNOSTICS_DIR?.trim();
  if (!directory) return undefined;
  return singleton || (singleton = createDiagnosticLogger(directory, { version: process.env.SUMOER_APP_VERSION }));
}
export function diagnostic(event: string, fields?: Record<string, unknown>): void { try { getDiagnosticLogger()?.log(event, fields); } catch { /* fail-contained */ } }
export function flushDiagnostics(): void { try { singleton?.flush(); } catch { /* fail-contained */ } }
