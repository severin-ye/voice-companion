import { createHash } from "node:crypto";
import type { MemoryCardText, MemoryRevision, MemoryView } from "./types.js";

export function cleanMemoryTitle(value: string): string {
  return value
    .replace(/^\s*#{1,6}\s*/, "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 48);
}

function deriveMemoryTitle(content: string): string {
  const firstThought = content
    .replace(/^\s*(?:[-*+]\s+|>\s*)/, "")
    .split(/[。！？!?；;\n]/, 1)[0]
    .replace(/[*_`#]/g, "")
    .replace(/^用户(?:的)?/, "")
    .trim();
  return cleanMemoryTitle(firstThought || "长期记忆").slice(0, 24) || "长期记忆";
}

export function parseMemoryCardText(value: string): MemoryCardText {
  const normalized = value.replace(/\r\n?/g, "\n").trim();
  const lines = normalized.split("\n");
  const firstContentLine = lines.findIndex((line) => line.trim().length > 0);
  const heading = firstContentLine >= 0
    ? lines[firstContentLine].match(/^\s*#{1,6}\s+(.+?)\s*$/)
    : undefined;
  if (heading && firstContentLine >= 0) {
    const content = [
      ...lines.slice(0, firstContentLine),
      ...lines.slice(firstContentLine + 1),
    ].join("\n").trim();
    return {
      title: cleanMemoryTitle(heading[1]) || "长期记忆",
      content: content || cleanMemoryTitle(heading[1]),
    };
  }
  return { title: deriveMemoryTitle(normalized), content: normalized };
}

export function serializeMemoryCardText(card: MemoryCardText): string {
  const title = cleanMemoryTitle(card.title);
  const content = card.content.replace(/\r\n?/g, "\n").trim();
  return `## ${title}\n\n${content}`;
}

export function createMemoryFingerprint(value: string): string {
  return createHash("sha256").update(normalizeMemoryIdentity(value), "utf8").digest("hex");
}

export function isChineseMemoryCard(card: MemoryCardText): boolean {
  const title = cleanMemoryTitle(card.title);
  const content = card.content.trim();
  if (!title || title.length > 48 || content.length < 4 || content.length > 2_000) return false;
  const text = `${title}\n${content}`;
  const chinese = text.match(/[\u3400-\u9fff]/g)?.length || 0;
  const latin = text.match(/[A-Za-z]/g)?.length || 0;
  return chinese >= 4 && chinese * 2 >= latin;
}

export function normalizeMemoryHistory(records: Array<Record<string, unknown>>): MemoryRevision[] {
  const timestamp = (value?: string): number => {
    const parsed = value ? Date.parse(value) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return records.flatMap((record): MemoryRevision[] => {
    const rawAction = String(record.action || "").toUpperCase();
    const rawValue = record.new_value ?? record.newValue;
    if (typeof rawValue !== "string" || !rawValue.trim()) return [];
    const action = rawAction === "ADD" ? "create" : rawAction === "DELETE" ? "delete" : "update";
    const atValue = record.updated_at ?? record.updatedAt ?? record.created_at ?? record.createdAt;
    const card = parseMemoryCardText(rawValue);
    return [{
      id: String(record.id ?? `${rawAction}-${String(atValue || "")}`),
      action,
      at: typeof atValue === "string" ? atValue : undefined,
      ...card,
    }];
  }).sort((left, right) => timestamp(right.at) - timestamp(left.at));
}

export function normalizeMemoryIdentity(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("zh-CN")
    .replace(/[\s*_#`>"'“”‘’。，、；：！？!?.,;:()（）\[\]【】<>《》-]+/g, "");
}

export function annotateMemoryIssues(memories: MemoryView[]): MemoryView[] {
  const seen = new Set<string>();
  const transient = /(?:询问|问的是|想知道|查询|回答).{0,10}(?:现在几点|当前时间|今天几号|当前日期|天气|气温|新闻|价格|汇率)|(?:现在几点|今天几号|天气怎么样|当前价格)/u;
  return [...memories].reverse().map((memory) => {
    const identity = JSON.stringify([memory.record?.world || 'real', memory.record?.subject || 'user', memory.record?.status || memory.status || 'current', memory.record?.evidenceStatus || '', memory.record?.category || '', memory.record?.commitmentState || '', memory.record?.progress || '', normalizeMemoryIdentity(parseMemoryCardText(memory.memory).content)]);
    const issues: MemoryView["issues"] = [];
    if (seen.has(identity)) issues.push("duplicate");
    else seen.add(identity);
    if (!isChineseMemoryCard(parseMemoryCardText(memory.memory))) issues.push("nonChinese");
    if (transient.test(memory.memory)) issues.push("transient");
    return issues.length ? { ...memory, issues } : memory;
  }).reverse();
}

export function planExactDuplicateMerge(memories: MemoryView[]): Array<{
  keepId: string;
  removeIds: string[];
  memory: string;
}> {
  const groups = new Map<string, MemoryView[]>();
  for (const memory of memories) {
    const key = `${memory.source || ""}\u0000${memory.memory}`;
    const group = groups.get(key) || [];
    group.push(memory);
    groups.set(key, group);
  }
  const timestamp = (value?: string) => {
    const parsed = value ? Date.parse(value) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
  };
  return [...groups.values()].flatMap((group) => {
    if (group.length < 2) return [];
    const ordered = [...group].sort((left, right) =>
      timestamp(left.createdAt) - timestamp(right.createdAt) || left.id.localeCompare(right.id));
    return [{ keepId: ordered[0].id, removeIds: ordered.slice(1).map((item) => item.id), memory: ordered[0].memory }];
  });
}

export function sortMemoriesNewestFirst(memories: MemoryView[]): MemoryView[] {
  const timestamp = (value?: string): number => {
    if (!value) return 0;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return memories
    .map((memory, index) => ({ memory, index }))
    .sort((left, right) =>
      timestamp(right.memory.updatedAt || right.memory.createdAt) - timestamp(left.memory.updatedAt || left.memory.createdAt)
      || left.index - right.index)
    .map(({ memory }) => memory);
}

