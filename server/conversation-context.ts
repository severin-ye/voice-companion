import { appendLocalClockContext } from "../shared/local-clock.js";
import { assistantTurnToModelText } from "../shared/assistant-content.js";
import type { MemoryRecall } from "./memory.js";
import type { StoredTurn } from "./store.js";

export function conversationHistory(turns: StoredTurn[]): Array<StoredTurn> {
  return turns.map(({ role, content, segments, playback, ...identity }) => ({
    ...identity, playback,
    role,
    content: role === "assistant" ? assistantTurnToModelText(content, segments, playback) : content,
  })).filter(({ content }) => Boolean(content.trim()));
}

/** Shared context for text, voice replies and greetings; committing history remains with each transport. */
export async function prepareConversationContext(
  input: { text: string; sleepMode: boolean; signal?: AbortSignal; recall?: boolean },
  dependencies: {
    recall: (query: string) => Promise<MemoryRecall>;
    buildSystem: (recall: MemoryRecall, sleepMode: boolean) => string;
    nowMs?: () => number;
    wallClock?: () => Date;
  },
) {
  input.signal?.throwIfAborted();
  const nowMs = dependencies.nowMs || Date.now;
  const startedAt = nowMs();
  const recall = input.recall === false ? { facts: [], preferences: [] } : await dependencies.recall(input.text);
  input.signal?.throwIfAborted();
  return {
    recall,
    memoryRecallMs: Math.max(0, nowMs() - startedAt),
    system: appendLocalClockContext(dependencies.buildSystem(recall, input.sleepMode), dependencies.wallClock?.()),
  };
}
