import type { MemoryRecord } from "./evidence.js";
import type { MemoryWriteReceipt } from "../../shared/memory-write.js";
export type MemoryKind = "fact" | "preference" | "interaction" | "rule";
export type MemoryCardText = { title: string; content: string };
export type OrganizedMemoryCard = MemoryCardText & { kind: MemoryKind; semantics?: Record<string, unknown> };
export type MemoryRecall = { facts: string[]; preferences: string[]; interactions?: string[] };
export type ExplicitMemoryResult =
  | { status: "written"; count: number; receipt?: MemoryWriteReceipt }
  | { status: "no_eligible_content" | "unavailable"; count: 0; receipt?: MemoryWriteReceipt };

export type MemoryRevision = MemoryCardText & {
  id: string;
  action: "create" | "update" | "delete";
  at?: string;
  sourceStoreId?: string;
  originalTitle?: string;
  originalVersion?: number;
  canonicalVersion?: number;
  branch?: 'canonical' | 'source';
};

export type MemoryView = {
  record?: MemoryRecord;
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


export type MemorySort = "importance" | "created" | "updated";
export type MemorySortOrder = "asc" | "desc";
export type MemoryListOptions = { sort?: MemorySort; order?: MemorySortOrder };
