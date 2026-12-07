import { promptText } from "../../shared/prompt-runtime.js";
import type { ToolCall, ToolRegistry } from "./tool-registry.js";
import { AgentBudget, raceAbort, type BudgetPhase } from "./budget.js";
import { randomUUID } from "node:crypto";

export type AgentMessage = { role: "system" | "user" | "assistant" | "tool"; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string };
export type ModelStep = { content?: string | null; tool_calls?: ToolCall[] };
export type AgentModel = (messages: AgentMessage[], tools: ReturnType<ToolRegistry["definitions"]>, signal: AbortSignal) => Promise<ModelStep>;

/** Compatibility for whole-message model tool markup; registry validation still owns execution. */
export function normalizeModelStep(result: ModelStep, definitions: ReturnType<ToolRegistry["definitions"]>): ModelStep {
  if (result.tool_calls?.length || !result.content || result.content.length > 16_000) return result;
  const blocks = result.content.match(/<tool_call>[\s\S]*?<\/tool_call>/gu) || [];
  if (blocks.length > 1) {
    if (blocks.length > 4 || result.content.replace(/<tool_call>[\s\S]*?<\/tool_call>/gu, "").trim()) return result;
    const normalized = blocks.map(content => normalizeModelStep({ content }, definitions));
    return normalized.every(step => step.tool_calls?.length === 1) ? { tool_calls: normalized.flatMap(step => step.tool_calls!) } : result;
  }
  const match = /^\s*<tool_call>\s*<function=([\w]+)>\s*([\s\S]*?)\s*<\/function>\s*<\/tool_call>\s*$/u.exec(result.content);
  const definition = match && definitions.find(tool => tool.function.name === match[1]);
  if (!match || !definition) return result;
  const args: Record<string, unknown> = Object.create(null);
  const properties = definition.function.parameters.properties as Record<string, { type?: string }> | undefined;
  let valid = true;
  const remainder = match[2].replace(/<parameter=([\w]+)>([\s\S]*?)<\/parameter>/gu, (_whole, name: string, value: string) => {
    const property = properties?.[name];
    if (Object.hasOwn(args, name)) { valid = false; return ""; }
    if (property?.type === "boolean" && /^(?:true|false)$/iu.test(value.trim())) args[name] = value.trim().toLowerCase() === "true";
    else if ((property?.type === "integer" || property?.type === "number") && /^-?\d+(?:\.\d+)?$/u.test(value.trim())) args[name] = Number(value);
    else args[name] = value; // Registry reports exact schema errors; do not silently guess parameter names.
    return "";
  });
  return valid && !remainder.trim() ? { tool_calls: [{ id: randomUUID(), type: "function", function: { name: match[1], arguments: JSON.stringify(args) } }] } : result;
}

export async function runAgent(input: {
  messages: AgentMessage[]; tools: ToolRegistry; model: AgentModel; signal: AbortSignal;
  review?: (text: string, signal: AbortSignal) => Promise<string | undefined>;
  maxSteps?: number;
  budget?: AgentBudget;
}): Promise<string> {
  const budget = input.budget ?? new AgentBudget(input.signal);
  const signal = AbortSignal.any([input.signal, budget.signal]);
  const run = <T>(operation: (signal: AbortSignal) => Promise<T>, phase: BudgetPhase = "answer") =>
    budget.run(stageSignal => raceAbort(operation, AbortSignal.any([signal, stageSignal])), phase);
  const messages = [...input.messages];
  const completed = new Map<string, { signature: string; content: string }>();
  const maxSteps = Number.isFinite(input.maxSteps) ? Math.max(1, Math.min(8, Math.trunc(input.maxSteps!))) : 8;
  let finishing = false;
  try {
  for (let step = 0; step < maxSteps; step++) {
    signal.throwIfAborted();
    const definitions = input.tools.definitions().filter(tool => budget.canCall(tool.function.name));
    const answerOnly = step >= Math.max(1, maxSteps - 3) || !budget.retrievalOpen || !definitions.length;
    if (answerOnly && !finishing) {
      finishing = true;
      messages.push({ role: "user", content: promptText("agent.loop.01") });
    }
    let result: ModelStep;
    // A model request may already be composing the answer at the retrieval cutoff.
    // Keep that answer; the registry still rejects all new tools after 30 seconds.
    try { result = await run(activeSignal => input.model(messages, answerOnly ? [] : definitions, activeSignal)); }
    catch (error) { signal.throwIfAborted(); if (!answerOnly && !budget.retrievalOpen) continue; throw error; }
    signal.throwIfAborted();
    result = normalizeModelStep(result, answerOnly ? [] : definitions);
    const calls = result.tool_calls || [];
    if (!calls.length) {
      const text = result.content?.trim();
      if (!text) throw new Error("Agent 没有返回回答或工具调用");
      if (/^<tool_call>/u.test(text)) {
        messages.push({ role: "assistant", content: text }, { role: "user", content: answerOnly ? promptText("agent.loop.02") : promptText("agent.loop.03") });
        continue;
      }
      const correction = input.review ? await run(activeSignal => input.review!(text, activeSignal)) : undefined;
      signal.throwIfAborted();
      if (!correction) return text;
      messages.push({ role: "assistant", content: text }, { role: "user", content: correction });
      continue;
    }
    if (answerOnly) continue;
    if (calls.length > 4) throw new Error("单步工具调用超过限制");
    messages.push({ role: "assistant", content: result.content || null, tool_calls: calls });
    for (const call of calls) {
      if (!call.id || call.type !== "function" || !call.function?.name || typeof call.function.arguments !== "string") throw new Error("模型工具调用格式无效");
      const signature = JSON.stringify(call.function);
      const previous = completed.get(call.id);
      if (previous && previous.signature !== signature) throw new Error("工具调用标识被重复用于不同任务");
      let content = previous?.content;
      if (content === undefined) {
        try { content = JSON.stringify(await input.tools.call(call, signal, budget)); }
        catch (error) {
          signal.throwIfAborted();
          if (budget.retrievalOpen) throw error;
          content = JSON.stringify({ status: "unavailable", error: promptText("agent.retrieval-ended") });
        }
      }
      completed.set(call.id, { signature, content });
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }
  return "用户，这次查询已达到处理上限，仍未得到可以确认的结论。我先停在这里，不让用户继续空等。";
  } finally { if (!input.budget) budget.dispose(); }
}
