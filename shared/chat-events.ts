import type { AssistantSegment } from "./assistant-content.js";
export type SearchFailure = "unconfigured" | "missing_query" | "no_sources" | "unverified_news" | "unverified_answer" | "timeout" | "provider_error" | "upstream_error" | "authentication" | "rate_limited" | "cancelled" | "insufficient_balance";
export type SearchAttempt = {
  query: string;
  durationMs: number;
  toolUsage: number;
  sourceCount: number;
  failure?: SearchFailure;
  error?: string;
};
export type SearchResult = {
  retrievalProvider?: 'searxng' | 'mimo' | 'deepseek';
  retrievalDurationMs?: number;
  articleReadDurationMs?: number;
  requested: boolean;
  started: boolean;
  toolUsage: number;
  pageUsage: number;
  sources: Array<{ title: string; url: string }>;
  failure?: SearchFailure;
  query?: string;
  durationMs?: number;
  attempts?: SearchAttempt[];
  articleChecks?: Array<{ url: string; status: "accepted" | "outside_date_range" | "not_article" | "unreadable"; publishedAt?: string }>;
};

export type ConversationStage =
  | "memory"
  | "deciding_search"
  | "search"
  | "search_plan"
  | "search_quick"
  | "search_read"
  | "search_deep"
  | "search_complete"
  | "generate"
  | "tts"
  | "playback";

export type ChatStreamEvent =
  | { type: "session"; sessionId: string; responseId: string }
  | { type: "status"; stage: ConversationStage; responseId?: string; searchOperationId?: string }
  | { type: "delta"; delta: string; text: string; segments?: AssistantSegment[]; responseId?: string }
  | { type: "done"; provider: string; text: string; segments?: AssistantSegment[]; sources: Array<{ title: string; url: string }>; responseId?: string; search?: SearchResult }
  | { type: "metrics"; responseId: string; metrics: Record<string, number | boolean | string | SearchResult | undefined> }
  | { type: "error"; message: string; responseId?: string };

const STAGE_LABELS: Record<ConversationStage, string> = {
  memory: "正在检索记忆",
  deciding_search: "正在判断是否需要联网",
  search: "正在联网搜索",
  search_plan: "正在规划联网搜索",
  search_quick: "正在快速搜索",
  search_read: "正在阅读来源",
  search_deep: "正在深度查证",
  search_complete: "联网检索结束",
  generate: "正在组织回答",
  tts: "正在合成语音",
  playback: "正在播放",
};

export function conversationStageLabel(stage: ConversationStage): string {
  return STAGE_LABELS[stage];
}
