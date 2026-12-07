export const DIAGNOSTIC_PREFIX = "[SumoerDiagnostic] ";

export type DiagnosticField = string | number | boolean;
export type NormalizedDiagnostic = { event: string; fields: Record<string, DiagnosticField> };

const EVENTS = new Set([
  "app.started", "app.stopped", "app.error", "app.window",
  "search.decision", "search.result", "agent.tool", "voice.session", "voice.message",
  "voice.playback", "voice.cue", "voice.error",
]);
const BOOLEANS = new Set([
  "enabled", "readyEnabled", "endEnabled", "searchEnabled", "sleepMode", "started",
  "requested", "cancelled", "muted", "capability", "allowed", "hasSources",
  "echoCancellation", "noiseSuppression", "autoGainControl", "voiceEvidence", "interruptMode",
]);
const NUMBERS = new Set([
  "volume", "searchVolume", "sampleRate", "currentTime", "durationMs", "duration",
  "gain", "peak", "bytes", "count", "sourceCount", "toolUsage", "pageUsage",
  "httpStatus", "exitCode", "pid", "port", "rate", "sequence", "pending", "active",
  "dropped", "queryLength", "textLength", "channels",
  "rms",
]);
const IDENTIFIERS = new Set(["responseId", "operationId", "sessionId", "callId"]);
const ENUMS = new Set(["kind", "state", "stage", "reason", "provider", "mode", "error"]);
const PLATFORMS = new Set(["aix", "android", "darwin", "freebsd", "haiku", "linux", "openbsd", "sunos", "win32", "browser", "unknown"]);
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const IDENTIFIER = /^[0-9A-Za-z._:-]{1,100}$/u;
const CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;
const SECRET = /(?:sk-|\bbearer\b|token\s*[:=]|api[_-]?key\s*[:=])/iu;

function safeString(value: unknown, key: string): string | undefined {
  const maxLength = key === "version" ? 32 : IDENTIFIERS.has(key) ? 100 : 64;
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) return undefined;
  if (SECRET.test(value)) return undefined;
  if (IDENTIFIERS.has(key)) return IDENTIFIER.test(value) ? value : undefined;
  if (key === "version") return SEMVER.test(value) ? value : undefined;
  if (key === "platform") return PLATFORMS.has(value) ? value : undefined;
  return ENUMS.has(key) && CODE.test(value) ? value : undefined;
}

export function diagnosticError(error: unknown): string {
  if (error instanceof Error) return error.name && CODE.test(error.name) && !SECRET.test(error.name) ? error.name : "Error";
  if (typeof error === "string") return "Error";
  if (error === null) return "NullError";
  return "UnknownError";
}

export function normalizeDiagnostic(value: unknown): NormalizedDiagnostic | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as { event?: unknown; fields?: unknown };
  if (typeof input.event !== "string" || !EVENTS.has(input.event)) return undefined;
  if (input.fields !== undefined && (!input.fields || typeof input.fields !== "object" || Array.isArray(input.fields))) return undefined;
  const fields: Record<string, DiagnosticField> = {};
  for (const [key, field] of Object.entries((input.fields || {}) as Record<string, unknown>)) {
    if (BOOLEANS.has(key) && typeof field === "boolean") fields[key] = field;
    else if (NUMBERS.has(key) && typeof field === "number" && Number.isFinite(field)) fields[key] = field;
    else if (IDENTIFIERS.has(key) || ENUMS.has(key) || key === "version" || key === "platform") {
      const safe = safeString(field, key);
      if (safe !== undefined) fields[key] = safe;
    }
  }
  return { event: input.event, fields };
}
