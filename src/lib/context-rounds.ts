export const DEFAULT_CONTEXT_ROUNDS = 50;
export const MIN_CONTEXT_ROUNDS = 1;
export const MAX_CONTEXT_ROUNDS = 500;
export const CONTEXT_ROUNDS_STORAGE_KEY = "sumoer.contextRounds";

export function normalizeContextRounds(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || String(value).trim() === "") return DEFAULT_CONTEXT_ROUNDS;
  return Math.min(MAX_CONTEXT_ROUNDS, Math.max(MIN_CONTEXT_ROUNDS, Math.trunc(parsed)));
}
