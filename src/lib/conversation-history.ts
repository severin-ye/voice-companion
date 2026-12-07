import type { Message } from "./api.js";

function contentKey(message: Message): string {
  return `${message.sessionId || ""}|${message.role}|${message.content}`;
}

export function mergeConversationHistory(current: Message[], server: Message[]): Message[] {
  const serverById = new Map(server.map((message) => [message.id, message]));
  const serverByContent = new Map<string, Message[]>();
  for (const message of server) {
    const key = contentKey(message);
    serverByContent.set(key, [...(serverByContent.get(key) || []), message]);
  }

  const consumedServerIds = new Set<number | string>();
  const merged = current.flatMap((message) => {
    if (typeof message.id === "number") {
      const fresh = serverById.get(message.id);
      if (fresh) consumedServerIds.add(fresh.id);
      return [fresh || message];
    }
    const replacements = serverByContent.get(contentKey(message)) || [];
    const replacement = replacements.find((candidate) => !consumedServerIds.has(candidate.id));
    if (!replacement) return [message];
    consumedServerIds.add(replacement.id);
    return [replacement];
  });

  for (const message of server) {
    if (!consumedServerIds.has(message.id)) merged.push(message);
  }
  return merged;
}
