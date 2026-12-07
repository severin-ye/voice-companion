import type { MemoryItem, Message } from "./api.js";

const SNAPSHOT_KEY = "sumoer:last-known-data:v2";
const LEGACY_SNAPSHOT_KEY = "sumoer:last-known-data:v1";

export type LocalDataSnapshot = {
  version: 2;
  dataIdentity?: string;
  turns: Message[];
  memories: MemoryItem[];
};

const EMPTY_SNAPSHOT: LocalDataSnapshot = { version: 2, turns: [], memories: [] };

function isSnapshot(value: unknown): value is LocalDataSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<LocalDataSnapshot>;
  return candidate.version === 2
    && (candidate.dataIdentity === undefined || typeof candidate.dataIdentity === "string")
    && Array.isArray(candidate.turns)
    && Array.isArray(candidate.memories);
}

export function createLocalDataSnapshot(storage?: Storage) {
  const load = (): LocalDataSnapshot => {
    if (!storage) return EMPTY_SNAPSHOT;
    try {
      const raw = storage.getItem(SNAPSHOT_KEY);
      if (!raw) return EMPTY_SNAPSHOT;
      const parsed: unknown = JSON.parse(raw);
      return isSnapshot(parsed) ? parsed : EMPTY_SNAPSHOT;
    } catch {
      // Fall through to the last snapshot format used by v0.2.1.
    }
    return EMPTY_SNAPSHOT;
  };

  const loadWithLegacyFallback = (): LocalDataSnapshot => {
    const current = load();
    if (!storage || storage.getItem(SNAPSHOT_KEY) !== null) return current;
    try {
      const raw = storage.getItem(LEGACY_SNAPSHOT_KEY);
      if (!raw) return current;
      const legacy = JSON.parse(raw) as { version?: unknown; turns?: unknown; memories?: unknown };
      if (legacy.version !== 1 || !Array.isArray(legacy.turns) || !Array.isArray(legacy.memories)) {
        return current;
      }
      return { version: 2, turns: legacy.turns as Message[], memories: legacy.memories as MemoryItem[] };
    } catch {
      return current;
    }
  };

  const save = (next: LocalDataSnapshot) => {
    try {
      storage?.setItem(SNAPSHOT_KEY, JSON.stringify(next));
    } catch {
      // The SQLite databases remain authoritative when browser storage is unavailable.
    }
  };

  return {
    load: loadWithLegacyFallback,
    saveHistory(turns: Message[], dataIdentity?: string) {
      const current = loadWithLegacyFallback();
      save({ ...current, dataIdentity: dataIdentity || current.dataIdentity, turns });
    },
    saveMemories(memories: MemoryItem[], dataIdentity?: string) {
      const current = loadWithLegacyFallback();
      save({ ...current, dataIdentity: dataIdentity || current.dataIdentity, memories });
    },
  };
}
