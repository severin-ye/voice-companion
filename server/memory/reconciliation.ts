import { defaultPromptText } from "../../shared/prompt-runtime.js";
import type { MemoryKind } from "./types.js";
import { classifyMemoryKind, hasUnsupportedCommitment, resolveMemoryKind } from "./rules.js";
import { isChineseMemoryCard } from "./cards.js";
export type ReconciliationKind = MemoryKind;
export type ReconciliationAction = "add" | "skip_duplicate" | "merge" | "supersede" | "keep_both";

export type ReconciliationCard = {
  id?: string;
  kind: ReconciliationKind;
  title: string;
  content: string;
  status?: "current" | "historical";
  metadata?: Record<string, unknown>;
};

export type ReconciliationDecision = {
  action: ReconciliationAction;
  targetId?: string;
  title: string;
  content: string;
  reason: string;
};

export const MEMORY_RECONCILIATION_SYSTEM = defaultPromptText("memory.reconciliation");

function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value = JSON.parse(cleaned.slice(start, end + 1));
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function parseReconciliationDecision(
  raw: string,
  candidate: Omit<ReconciliationCard, "id">,
  matches: ReconciliationCard[],
): ReconciliationDecision {
  const value = extractJsonObject(raw);
  const action = value?.action;
  const validActions: ReconciliationAction[] = ["add", "skip_duplicate", "merge", "supersede", "keep_both"];
  if (!validActions.includes(action as ReconciliationAction)) {
    return { action: "keep_both", title: candidate.title, content: candidate.content, reason: "整理结果无法验证，已安全保留两条。" };
  }
  const decision: ReconciliationDecision = {
    action: action as ReconciliationAction,
    targetId: typeof value?.targetId === "string" ? value.targetId : undefined,
    title: typeof value?.title === "string" && value.title.trim() ? value.title.trim() : candidate.title,
    content: typeof value?.content === "string" && value.content.trim() ? value.content.trim() : candidate.content,
    reason: typeof value?.reason === "string" && value.reason.trim() ? value.reason.trim() : "记忆整理 Agent 未提供原因。",
  };
  const target = matches.find((match) => match.id === decision.targetId);
  if (!isChineseMemoryCard(decision)
    || (candidate.kind !== "rule" && classifyMemoryKind(decision) === "rule")
    || hasUnsupportedCommitment(decision.content, [candidate.content, ...(target ? [target.content] : [])])) {
    return { action: "keep_both", title: candidate.title, content: candidate.content, reason: "整理结果引入了规则或无证据承诺，已保留原始候选。" };
  }
  if (["skip_duplicate", "merge", "supersede"].includes(decision.action)) {
    if (!target || resolveMemoryKind(target, target.kind) !== candidate.kind || target.status === "historical") {
      return { action: "keep_both", title: candidate.title, content: candidate.content, reason: "整理结果引用了无效目标，已安全保留两条。" };
    }
  }
  return decision;
}

export function buildReconciliationInput(candidate: Omit<ReconciliationCard, "id">, matches: ReconciliationCard[]): string {
  return JSON.stringify({
    candidate,
    relatedExistingMemories: matches.map((match) => ({
      id: match.id, kind: match.kind, title: match.title, content: match.content, status: match.status || "current", metadata: match.metadata,
    })),
  });
}
