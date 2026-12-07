import type { Message } from "./api.js";
import type { VoiceMessage } from "./voice-message.js";

type TranscriptStateOptions = {
  sessionId: string;
  now: () => string;
  createId: () => string;
};

function responseMessageId(role: "user" | "assistant", responseId: string): string {
  return `voice:${role}:${responseId}`;
}

export function applyVoiceMessageToHistory(
  current: Message[],
  message: VoiceMessage,
  options: TranscriptStateOptions,
): Message[] {
  // The server final transcript retains all generated text; interruption only stops audio.
  if (message.kind === "interrupted") return current;
  const terminatedResponseId = message.kind === "error" ? message.responseId : undefined;
  if (terminatedResponseId) {
    return current.filter((item) => item.id !== responseMessageId("assistant", terminatedResponseId));
  }
  if (message.kind !== "transcript" || !message.text.trim()) return current;
  if (message.role === "user" && !message.final) return current;

  const id = message.responseId
    ? responseMessageId(message.role, message.responseId)
    : options.createId();
  const index = current.findIndex((item) => item.id === id);
  const next: Message = {
    id,
    sessionId: options.sessionId,
    role: message.role,
    content: message.text,
    segments: message.role === "assistant" ? message.segments : undefined,
    createdAt: index >= 0 ? current[index].createdAt : options.now(),
  };
  if (index < 0) return [...current, next];
  return current.map((item, itemIndex) => itemIndex === index ? next : item);
}
