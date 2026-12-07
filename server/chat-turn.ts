import { GrowthResponseScope, checkGrowthResponseSources } from "./growth/response-scope.js";
import { promptText } from "../shared/prompt-runtime.js";
import {withUsageContext} from './usage.js';
import { guardMemoryAcknowledgements } from "../shared/memory-ack.js";
import { prepareMemoryForConversation, memoryReceiptOnly } from './memory-foreground.js';
import type { MemoryWriteReceipt } from "../shared/memory-write.js";
import type { ChatStreamEvent } from "../shared/chat-events.js";
import { resolveLocalClockAnswer } from "../shared/local-clock.js";
import { prepareConversationContext } from "./conversation-context.js";
import { filterRiskyTail, sanitizeAssistantText } from "../shared/risk-output-filter.js";
import {
  AssistantContentStream,
  assistantSegmentsToDisplayText,
  coalesceAssistantSegments,
  type AssistantSegment,
} from "../shared/assistant-content.js";
import type { RequestedProvider } from "../shared/provider.js";
import type { ChatInput, ChatResult, ChatStream } from "./chat.js";
import type { MemoryRecall } from "./memory.js";
import type { TurnLatency } from "./store.js";
import { createHash, randomUUID } from "node:crypto";
import type { AgentCapabilities } from "./agent/capabilities.js";

export type ChatTurnInput = {
  sessionId: string;
  responseId: string;
  text: string;
  provider: RequestedProvider;
  sleepMode: boolean;
  contextRounds: number;
  signal?: AbortSignal;
};

export type ChatTurnDependencies = {
  prepareMemoryTurn?: (input: ChatTurnInput) => Promise<{ receipt?: MemoryWriteReceipt; systemContext?: string; feedback?: string }>;
  confirmMemoryAcknowledgement?: (input: ChatTurnInput) => Promise<MemoryWriteReceipt>;
  assessMemoryAcknowledgement?: (reply:string,input:ChatTurnInput)=>Promise<boolean>;
  queryMemory?: (query: string, topK: number, signal: AbortSignal, context?: { sessionId: string }) => ReturnType<NonNullable<AgentCapabilities["queryMemory"]>>;
  recall: (query: string) => Promise<MemoryRecall>;
  buildSystem: (recall: MemoryRecall, sleepMode: boolean) => string;
  listHistory: (sessionId: string, contextRounds: number) => Array<{ role: "user" | "assistant"; content: string }>;
  listSearchHistory?: (sessionId: string) => NonNullable<ChatInput["history"]>;
  openStream: (input: ChatInput) => Promise<ChatStream>;
  appendTurn: (sessionId: string, role: "user" | "assistant", content: string, segments?: AssistantSegment[], operationId?: string) => void;
  completedTurn?: (responseId: string, requestHash: string) => ChatTurnResult | undefined;
  commitTurn?: (responseId: string, requestHash: string, user: string, result: ChatTurnResult) => boolean;
  observeTurn?: (user: string, assistant: string, input: ChatTurnInput) => void;
  queueExplicitMemory: (responseId: string, sessionId: string, userText: string) => void;
  saveLatency: (latency: TurnLatency) => void;
  nowMs?: () => number;
  wallClock?: () => Date;
};

export type ChatTurnResult = ChatResult & { sessionId: string; segments?: AssistantSegment[]; memories: string[] };

export async function runChatTurn(
  input: ChatTurnInput,
  dependencies: ChatTurnDependencies,
  emit: (event: ChatStreamEvent) => void = () => undefined,
): Promise<ChatTurnResult | undefined> {
  const controller = new AbortController();
  const scope = new GrowthResponseScope(() => {
    emit({ type: 'error', responseId: input.responseId, message: '回答引用的成长来源已变更，已取消旧回答。' });
    controller.abort(new DOMException('Growth source invalidated', 'AbortError'));
  });
  const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
  const guardedEmit = (event: ChatStreamEvent) => { if (scope.check()) { signal.throwIfAborted(); emit(event); } };
  try {
    return await scope.run(() => withUsageContext({sessionId:input.sessionId,responseId:input.responseId,traceId:input.responseId,trigger:'conversation',stage:'conversation.reply'},()=>runChatTurnScoped({...input, signal}, {...dependencies, observeTurn: (user, assistant) => dependencies.observeTurn?.(user, assistant, input)}, guardedEmit)));
  } finally { scope.dispose(); }
}

async function runChatTurnScoped(
  input: ChatTurnInput,
  dependencies: ChatTurnDependencies,
  emit: (event: ChatStreamEvent) => void = () => undefined,
): Promise<ChatTurnResult | undefined> {
  const nowMs = dependencies.nowMs || Date.now;
  const wallClock = dependencies.wallClock || (() => new Date());
  const startedAt = nowMs();
  input.signal?.throwIfAborted();
  const requestHash = createHash("sha256").update(JSON.stringify([
    input.sessionId, input.text, input.provider, input.sleepMode, input.contextRounds,
  ])).digest("hex");
  const completed = dependencies.completedTurn?.(input.responseId, requestHash);
  if (completed) {
    emit({ type: "session", sessionId: input.sessionId, responseId: input.responseId });
    emit({ type: "delta", delta: completed.text, text: completed.text, segments: completed.segments, responseId: input.responseId });
    emit({ type: "done", provider: completed.provider, text: completed.text, segments: completed.segments, sources: completed.sources || [], search: completed.search, responseId: input.responseId });
    return completed;
  }
  const commit = (result: ChatTurnResult) => {
    checkGrowthResponseSources();
    input.signal?.throwIfAborted();
    if (dependencies.commitTurn) {
      if (!dependencies.commitTurn(input.responseId, requestHash, input.text, result)) return;
    } else {
      dependencies.appendTurn(input.sessionId, "user", input.text);
      dependencies.appendTurn(input.sessionId, "assistant", result.text, result.segments);
    }
    dependencies.observeTurn?.(input.text, result.text, input);
  };
  const localAnswer = resolveLocalClockAnswer(input.text, wallClock());

  dependencies.saveLatency({
    responseId: input.responseId,
    sessionId: input.sessionId,
    channel: "text",
    webSearchUsed: false,
  });
  emit({ type: "session", sessionId: input.sessionId, responseId: input.responseId });
  dependencies.queueExplicitMemory(input.responseId, input.sessionId, input.text);
  if (localAnswer) {
    emit({ type: "status", stage: "generate", responseId: input.responseId });
    emit({ type: "delta", delta: localAnswer, text: localAnswer, responseId: input.responseId });
    const result: ChatTurnResult = { provider: "local-clock", text: localAnswer, sources: [], sessionId: input.sessionId, memories: [] };
    commit(result);
    const totalMs = Math.max(0, nowMs() - startedAt);
    const latency: TurnLatency = {
      responseId: input.responseId,
      sessionId: input.sessionId,
      channel: "text",
      provider: "local-clock",
      modelFirstTokenMs: totalMs,
      firstTextSentMs: totalMs,
      totalMs,
      webSearchUsed: false,
    };
    dependencies.saveLatency(latency);
    emit({ type: "metrics", responseId: input.responseId, metrics: latency });
    emit({ type: "done", provider: "local-clock", text: localAnswer, sources: [], responseId: input.responseId });
    return result;
  }

  emit({ type: "status", stage: "generate", responseId: input.responseId });
  const history = dependencies.listHistory(input.sessionId, input.contextRounds);
  const preparedMemory = await prepareMemoryForConversation(dependencies.prepareMemoryTurn ? () => dependencies.prepareMemoryTurn!(input) : undefined, input.signal);
  input.signal?.throwIfAborted();
  const { recall, memoryRecallMs, system } = await prepareConversationContext({ ...input, recall: false }, dependencies);
  let searched = false;
  const modelOpenedAt = nowMs();
  const receiptOnly=memoryReceiptOnly(input.text,preparedMemory);
  const stream:ChatStream = receiptOnly ? {provider:'local-memory',deltas:(async function*(){})(),metadata:{sources:[]}} : await dependencies.openStream({
    responseId: input.responseId,
    requested: input.provider,
    system: [system, preparedMemory?.systemContext, preparedMemory?.feedback ? promptText("memory.chat_turn.01") : undefined].filter(Boolean).join('\n\n'),
    history,
    searchHistory: dependencies.listSearchHistory?.(input.sessionId),
    user: input.text,
    webSearch: true,
    agent: { queryMemory: dependencies.queryMemory ? (query, topK, signal) => dependencies.queryMemory!(query, topK, signal, { sessionId: input.sessionId }) : (async query => ({ status: "ok", data: await dependencies.recall(query) })) },
    env: process.env,
    signal: input.signal,
    searchOperationId: randomUUID(),
    onSearchPhase: (stage, searchOperationId) => {
      searched = true;
      emit({ type: "status", stage, responseId: input.responseId, searchOperationId });
    },
    onSearchResult: (search) => dependencies.saveLatency({ responseId: input.responseId, sessionId: input.sessionId, channel: "text", search, webSearchUsed: Boolean(search.toolUsage || search.sources.length) }),
  });
  const modelOpenMs = Math.max(0, nowMs() - modelOpenedAt);
  const contentStream = new AssistantContentStream();
  let segments: AssistantSegment[] = [];
  let displayText = "";
  let modelFirstTokenMs: number | undefined;
  let firstTextSentMs: number | undefined;
  let announcedGeneration = !searched;
  let riskRejected = false;

  for await (const delta of guardMemoryAcknowledgements(filterRiskyTail(stream.deltas, {
    onRejected: () => { riskRejected = true; },
  }), preparedMemory?.receipt ? async () => preparedMemory.receipt! : dependencies.confirmMemoryAcknowledgement ? () => dependencies.confirmMemoryAcknowledgement!(input) : undefined,dependencies.assessMemoryAcknowledgement?reply=>dependencies.assessMemoryAcknowledgement!(reply,input):undefined, { feedback: preparedMemory?.feedback, feedbackOnly:receiptOnly })) {
    input.signal?.throwIfAborted();
    if (!delta) continue;
    if (!announcedGeneration) {
      announcedGeneration = true;
      emit({ type: "status", stage: "generate", responseId: input.responseId });
    }
    const incoming = contentStream.push(delta);
    if (!incoming.length) continue;
    segments = coalesceAssistantSegments([...segments, ...incoming]);
    const nextDisplayText = assistantSegmentsToDisplayText(segments);
    const displayDelta = nextDisplayText.slice(displayText.length);
    displayText = nextDisplayText;
    const elapsed = Math.max(0, nowMs() - startedAt);
    modelFirstTokenMs ??= elapsed;
    firstTextSentMs ??= elapsed;
    emit({ type: "delta", delta: displayDelta, text: displayText, segments, responseId: input.responseId });
  }
  if (riskRejected) {
    dependencies.appendTurn(input.sessionId, "user", input.text, undefined, input.responseId);
    emit({ type: "error", message: "请求被上游安全策略拒绝", responseId: input.responseId });
    return;
  }
  const finalSegments = contentStream.finish();
  if (finalSegments.length) {
    segments = coalesceAssistantSegments([...segments, ...finalSegments]);
    const nextDisplayText = assistantSegmentsToDisplayText(segments);
    const displayDelta = nextDisplayText.slice(displayText.length);
    displayText = nextDisplayText;
    if (displayDelta) emit({ type: "delta", delta: displayDelta, text: displayText, segments, responseId: input.responseId });
  }
  const text = sanitizeAssistantText(displayText.trim());
  if (!text) throw new Error(`${stream.provider} 没有返回可用文本`);
  const result: ChatTurnResult = {
    provider: stream.provider, text, segments, sources: [...stream.metadata.sources],
    webSearchUsage: stream.metadata.webSearchUsage,
    search: stream.metadata.search,
    sessionId: input.sessionId, memories: [...recall.facts, ...recall.preferences],
  };
  commit(result);
  const totalMs = Math.max(0, nowMs() - startedAt);
  const latency: TurnLatency = {
    responseId: input.responseId,
    sessionId: input.sessionId,
    channel: "text",
    provider: stream.provider,
    memoryRecallMs,
    modelOpenMs,
    modelFirstTokenMs,
    firstTextSentMs,
    totalMs,
    webSearchUsed: Boolean(stream.metadata.search?.toolUsage || stream.metadata.webSearchUsage?.toolUsage || stream.metadata.sources.length),
    search: stream.metadata.search,
  };
  dependencies.saveLatency(latency);
  emit({ type: "metrics", responseId: input.responseId, metrics: latency });
  emit({
    type: "done",
    provider: stream.provider,
    text,
    segments,
    sources: [...stream.metadata.sources],
    search: stream.metadata.search,
    responseId: input.responseId,
  });
  return result;
}
