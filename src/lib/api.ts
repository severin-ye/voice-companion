import { consumeChatEventStream, type ChatStreamEvent } from "./chat-stream.js";
import type { AssistantSegment } from "../../shared/assistant-content.js";
import type {MemoryWriteReceipt} from "../../shared/memory-write.js";

export type Health = {
  ok: boolean;
  instanceToken?: string;
  instance: {
    token?: string;
    pid: number;
    startedAt: string;
    mode: "desktop" | "development" | "isolated-test" | "server";
    dataIdentity: string;
    turnCount: number;
  };
  runtime: {
    mode: "demo" | "live";
    missing: string[];
    providers: {
      primary: "deepseek";
      mimoAvailable: boolean;
      deepseekModel: "deepseek-flash";
      doubaoAvailable: boolean;
      deepseekAvailable: boolean;
    };
  };
  memory: {
    engine: string;
    available: boolean;
    configured: boolean;
    lastError?: string;
    seed: { imported: boolean };
  };
  speech: {
    transport: string;
    path: string;
    configured: boolean;
    keySource?: string;
    ttsProvider?: string;
    voiceName?: string;
    asrConfigured?: boolean;
    ttsConfigured?: boolean;
    missing: string[];
  };
};

const API_BASE = import.meta.env.VITE_API_BASE || "";
let pairing: Promise<void> | undefined;
async function ensurePaired(): Promise<void> {
  if (typeof window === "undefined") return;
  const token = new URLSearchParams(window.location.hash.slice(1)).get("access");
  if (!token) return;
  pairing ||= (async () => {
    const response = await fetch(`${API_BASE}/api/access`, {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    await response.json();
    if (!response.ok) throw new Error("配对链接已失效，请使用当前语音陪伴助手服务的配对链接重新打开");
    const url = new URL(window.location.href); url.hash = "";
    window.history.replaceState(null, "", url);
  })().catch((error) => { pairing = undefined; throw error; });
  await pairing;
}

export type PersonaCardDocument = {
  preamble: string;
  cards: Array<{ id: string; title: string; body: string }>;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  await ensurePaired();
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    cache: "no-store",
    credentials: "include",
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const data = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || `请求失败：${response.status}`);
  return data;
}

export const api = {
  prepareVoiceCues:()=>request<{available:boolean}>("/api/voice/cues"),
  playVoiceCue:(input:{owner:string;id:string;kind:"ready"|"end"|"search-quick"|"search-deep";gain:number})=>request<{ok:true;route:"windows"}>("/api/voice/cues/play",{method:"POST",body:JSON.stringify(input)}),
  stopVoiceCue:(input:{owner:string;id?:string})=>request<{ok:true}>("/api/voice/cues/stop",{method:"POST",body:JSON.stringify(input)}),
  voiceUrl: (path = "/api/voice") => {
    const base = new URL(API_BASE || window.location.origin, window.location.origin);
    base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
    base.pathname = path;
    base.search = "";
    return base.toString();
  },
  health: async () => {
    const health = await request<Health>("/api/health");
    const expected = typeof window === "undefined"
      ? undefined
      : new URLSearchParams(window.location.search).get("instance") || undefined;
    if (expected && health.instanceToken !== expected) {
      throw new Error("当前页面连接的不是启动它的语音陪伴助手服务实例");
    }
    return health;
  },
  history: (options: { limit?: number; beforeId?: number } = {}) => {
    const query = new URLSearchParams({ limit: String(options.limit || 200) });
    if (options.beforeId !== undefined) query.set("beforeId", String(options.beforeId));
    return request<{
      turns: Message[];
      total: number;
      hasMore: boolean;
      nextBeforeId?: number;
      dataIdentity: string;
    }>(`/api/history?${query}`);
  },
  endSession: (sessionId: string, reason: "manual" | "silence") =>
    request<{ ok: true; sessionId: string; dreamStatus: "open" | "pending" | "processing" | "completed" | "failed" }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/end`,
      { method: "POST", body: JSON.stringify({ reason }) },
    ),
  dreams: (limit = 100) => request<{ dreams: DreamActivity[] }>(`/api/dreams?limit=${limit}`),
  persona: () => request<{ content: string }>("/api/persona"),
  updatePersona: (content: string) =>
    request<{ ok: true; content: string }>("/api/persona", {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),
  personaCards: () => request<PersonaCardDocument>("/api/persona/cards"),
  updatePersonaCards: (document: PersonaCardDocument) =>
    request<PersonaCardDocument>("/api/persona/cards", {
      method: "PUT",
      body: JSON.stringify(document),
    }),
  memories: () => request<{ memories: MemoryItem[]; available: boolean }>("/api/memories"),
  memoryReconciliationLogs: (options: { limit?: number; beforeId?: number; sessionId?: string } = {}) => {
    const query = new URLSearchParams({ limit: String(options.limit || 100) });
    if (options.beforeId !== undefined) query.set("beforeId", String(options.beforeId));
    if (options.sessionId) query.set("sessionId", options.sessionId);
    return request<{ logs: MemoryReconciliationLog[]; total: number; hasMore: boolean; nextBeforeId?: number }>(`/api/memory-reconciliation/logs?${query}`);
  },
  importSeed: () =>
    request<{ imported: boolean; count: number }>("/api/memories/import-seed", {
      method: "POST",
    }),
  importMemories: (text: string) =>
    request<{ imported: number; cards: Array<{ kind: MemoryKind; title: string; content: string }> }>("/api/memories/import", {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  memoryHistory: (id: string) =>
    request<{ revisions: MemoryRevision[] }>(`/api/memories/${id}/history`),
  updateMemory: (id: string, card: { title: string; content: string; kind?: MemoryKind }) =>
    request<{ ok: true }>(`/api/memories/${id}`, {
      method: "PATCH",
      body: JSON.stringify(card),
    }),
  deleteMemory: (id: string) =>
    request<{ ok: true }>(`/api/memories/${id}`, { method: "DELETE" }),
  chat: (payload: {
    sessionId?: string;
    requestId?: string;
    text: string;
    provider: "auto" | "mimo" | "doubao" | "deepseek";
    sleepMode: boolean;
    contextRounds: number;
  }) =>
    request<{ provider: string; text: string; sessionId: string; sources?: Array<{ title: string; url: string }> }>("/api/chat", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  chatStream: async (payload: {
    sessionId?: string;
    requestId?: string;
    text: string;
    provider: "auto" | "mimo" | "doubao" | "deepseek";
    sleepMode: boolean;
    contextRounds: number;
  }, onEvent: (event: ChatStreamEvent) => void, signal?: AbortSignal) => {
    await ensurePaired();
    const response = await fetch(`${API_BASE}/api/chat/stream`, {
      method: "POST",
      cache: "no-store",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    await consumeChatEventStream(response, onEvent);
  },
  reportLatency: (responseId: string, timing: { firstTextRenderedMs?: number; firstPlaybackMs?: number }) =>
    request<{ ok: true }>(`/api/diagnostics/latency/${responseId}`, {
      method: "PATCH",
      body: JSON.stringify(timing),
    }),
};

export type Message = {
  id: number | string;
  sessionId?: string;
  role: "user" | "assistant";
  content: string;
  createdAt?: string;
  sources?: Array<{ title: string; url: string }>;
  segments?: AssistantSegment[];
};

export type MemoryItem = {
  id: string;
  memory: string;
  title?: string;
  content?: string;
  source?: string;
  createdAt?: string;
  updatedAt?: string;
  issues?: Array<"duplicate" | "nonChinese" | "transient">;
  sourceSessionId?: string;
  evidence?: string[];
  kind?: MemoryKind;
  status?: "current" | "historical";
  validFrom?: string;
  validTo?: string;
  supersedesId?: string;
};

export type MemoryKind = "fact" | "preference" | "interaction" | "rule";

export type MemoryReconciliationLog = {
  id: number;
  runId: string;
  sessionId?: string;
  candidateFingerprint: string;
  candidateKind: MemoryKind;
  candidateTitle: string;
  candidateContent: string;
  matchedMemories: Array<{ id?: string; kind?: MemoryKind; title?: string; content?: string; status?: string }>;
  decision: "add" | "skip_duplicate" | "merge" | "supersede" | "keep_both";
  targetMemoryId?: string;
  reason: string;
  before?: unknown;
  after?: unknown;
  resultMemoryId?: string;
  provider?: string;
  status: "applied" | "fallback" | "error";
  createdAt: string;
};

export type MemoryRevision = {
  id: string;
  action: "create" | "update" | "delete";
  at?: string;
  title: string;
  content: string;
};

export type DreamEvent = {
  id: number;
  sessionId: string;
  stage: "queued" | "reviewing" | "recall" | "extract" | "reconcile" | "completed" | "failed";
  detail: string;
  createdAt: string;
};

export type DreamActivity = {
  sessionId: string;
  startedAt: string;
  endedAt?: string;
  endReason?: "manual" | "silence" | "legacy";
  dreamStatus: "open" | "pending" | "processing" | "completed" | "failed";
  dreamedAt?: string;
  memoryCount: number;
  memoryReceipt?:MemoryWriteReceipt;
  dreamError?: string;
  currentStage?: DreamEvent["stage"];
  currentDetail?: string;
  events: DreamEvent[];
};
