import type { ChatStreamEvent } from "../../shared/chat-events.js";

export { conversationStageLabel } from "../../shared/chat-events.js";
export type { ChatStreamEvent, ConversationStage } from "../../shared/chat-events.js";

export async function consumeChatEventStream(
  response: Response,
  onEvent: (event: ChatStreamEvent) => void,
): Promise<void> {
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(detail || `请求失败：${response.status}`);
  }
  if (!response.body) throw new Error("服务没有返回流式响应");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  while (true) {
    const { value, done } = await reader.read();
    pending += decoder.decode(value, { stream: !done });
    const lines = pending.split("\n");
    pending = done ? "" : lines.pop() || "";
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      onEvent(JSON.parse(line) as ChatStreamEvent);
    }
    if (done) break;
  }
  const tail = pending.trim();
  if (tail) onEvent(JSON.parse(tail) as ChatStreamEvent);
}
