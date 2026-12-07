import { defaultPromptText } from "../../shared/prompt-runtime.js";
import type { MemoryWriteIssue } from "../../shared/memory-write.js";
import { evidenceGuard, parseMemorySemantics, sourceFidelityProblem } from "./evidence.js";
import type { MemoryCardText, MemoryKind, OrganizedMemoryCard } from "./types.js";
import { cleanMemoryTitle, isChineseMemoryCard, normalizeMemoryIdentity, parseMemoryCardText } from "./cards.js";

const TRANSIENT_MEMORY_PATTERNS = [
  /(?:现在|目前)?(?:几点|什么时间|日期|几号|星期几|周几)/,
  /(?:现在|目前|今天)(?:是|为).{0,8}(?:点|时|号|日|星期|周)/,
  /(?:今天|明天|后天|这周|本周).{0,8}(?:天气|气温|下雨|下雪|空气质量)/,
  /(?:天气|气温|降雨|下雪).{0,8}(?:吗|如何|怎样|多少|怎么样)/,
  /(?:最新|当前|今天).{0,10}(?:新闻|热搜|价格|汇率|股价|比分|赛程)/,
];

const EXPLICIT_MEMORY_PATTERN = /(?:记住|别忘了|以后要|长期|一直|我叫|我的名字|我喜欢|我不喜欢|我讨厌|我习惯|我希望|请不要|不要再)/;

/** A check of an earlier write is read-only. A separate imperative still wins. */
export function isMemoryStatusQuestion(value:string):boolean {
  const text=value.trim();
  // A trailing conversational check qualifies the imperative, not a previous
  // operation. Do not reinterpret “remember X, understood?” as a status lookup.
  const clauses=text.split(/[，,。；;！!？?\n]/u).map(part=>part.trim()).filter(Boolean);
  if(clauses.length===1&&/^(?:(?:你|以后|今后|下次|一定|务必|要|得|请|帮我|给我|牢牢|好好)\s*)*(?:把.{0,80})?(?:记住|记下来|保存|存入).+(?:知道|明白|听清|懂|清楚)(?:了)?(?:吗|么)[？?]?$/u.test(text))return false;
  if(clauses.length>1&&/^(?:你)?(?:知道|明白|听清|懂|清楚|可以|好)(?:了)?(?:吗|么|没|没有)?$/u.test(clauses.at(-1)!)
    &&clauses.slice(0,-1).some(clause=>/^(?:(?:你|以后|今后|下次|一定|务必|要|得|请|帮我|给我|牢牢|好好)\s*)*(?:把.{0,80})?(?:记住|记下来|保存|存入)/u.test(clause)))return false;
  if (/(?:请|务必|帮我|替我|给我|就|再|重新)(?:把.{0,80})?(?:记住|记下来|保存|存入)|(?:没|未|没有).{0,8}(?:的话|就).{0,8}(?:记住|保存)/u.test(text)) return false;
  return /(?:记住|记下|保存|写入|存入|存进(?:去)?|记到).{0,16}(?:没有|没(?:有)?呀|了吗|了么|了没|成功.{0,3}[吗么没]|[吗么]|了没有)|(?:是否|有没有|是不是).{0,12}(?:记住|保存|写入|存入|存进(?:去)?)|(?:记忆|保存).{0,8}(?:进度|状态|结果)/u.test(text);
}

export function isExplicitMemoryRequest(value: string, context: string = ""): boolean {
  const text = value.trim();
  if (!text || isMemoryStatusQuestion(text) || /(?:不记得|没记得|还记得|记得吗|记不记得|是否记得)/u.test(text)) return false;
  // Deictic write commands need a nearby memory conversation, not merely a writing task.
  if (/^(?:那|好|嗯|就|请|你|现在|帮我|把|这条|这个|刚才|的|内容|资料|牢牢|再|重新|，|,|\s)*(?:写进去|保存这条|保存这个|保存下来|存进去)(?:吧|啊|了|。|！|!|\s)*$/u.test(text)
    && (/(?:记忆|记住|保存|记录)/u.test(context) || Boolean(context.trim()) && !/(?:写(?:一|个|篇|段|小说|文章)|文案|作文|草稿|邮件|代码|报告)/u.test(context))) return true;
  return /(?:请|一定要|务必|要|得|帮我|替我|给我)?记(?:住|下来|一下)|别忘(?:了|记)|以后(?:要)?记得|把.{1,120}记(?:住|下来)/u.test(text);
}

const INTERACTION_MEMORY_PATTERN = /(?:约定|约好|答应|承诺|下次|以后(?:要|不能|得)|共同计划|一起计划|未来(?:要|会)|不能再|不要再因|加(?:上|入).{0,8}(?:搜索|时间|能力))/u;
const MEMORY_RULE_PATTERN = /(?:记忆容量|写入.{0,4}记忆|记忆门控|记忆规则|不要记录|不得记录|不要擅自写入)/u;
const PREFERENCE_PATTERN = /(?:偏好|兴趣|喜欢|不喜欢|讨厌|希望|习惯|要求|回答方式|先讲核心|抢话|重新讲|机械追问|陪伴)/u;

export function classifyMemoryKind(card: MemoryCardText): MemoryKind {
  const text = `${card.title}\n${card.content}`;
  if (MEMORY_RULE_PATTERN.test(text)) return "rule";
  if (INTERACTION_MEMORY_PATTERN.test(text)) return "interaction";
  if (PREFERENCE_PATTERN.test(text)) return "preference";
  return "fact";
}

export function resolveMemoryKind(card: MemoryCardText, declared: unknown): MemoryKind {
  const inferred = classifyMemoryKind(card);
  if (inferred === "rule" || declared === "rule") return "rule";
  return declared === "fact" || declared === "preference" || declared === "interaction" ? declared : inferred;
}

export function hasUnsupportedCommitment(content: string, evidence: string[]): boolean {
  const commitment = /(?:约定|约好|答应|承诺|达成一致|说定|兑现|履行|已经完成|已经做到)/u;
  return commitment.test(content) && !evidence.some((quote) =>
    commitment.test(quote) && !/(?:请|希望|想让|能不能|可以|还没|没有|未曾|不曾|别|不要).{0,10}(?:约定|约好|答应|承诺|达成一致|兑现|履行|完成|做到)/u.test(quote));
}

/** All automatic and explicit writes pass this gate before reconciliation or mutation. */
export function validateMemoryWrite(card: OrganizedMemoryCard, metadata: Record<string, unknown>): boolean {
  if (!isChineseMemoryCard(card)) return false;
  if (resolveMemoryKind(card, card.kind) === "rule") {
    return card.kind === "rule" && metadata.trusted === true
      && (metadata.source === "imported" || metadata.source === "explicit-conversation");
  }
  const evidence = Array.isArray(metadata.evidence)
    ? metadata.evidence.filter((value): value is string => typeof value === "string") : [];
  if (metadata.source === "dream" || metadata.source === "conversation" || metadata.source === "explicit-conversation" || metadata.source === "imported") {
    return evidence.length > 0 && evidenceGuard(card, metadata) && !hasUnsupportedCommitment(card.content, evidence);
  }
  return true;
}

export const MEMORY_WRITE_RULES_SYSTEM = defaultPromptText("memory.write-rules");

/** A narrowly identified provenance condition is discharged by exact user evidence.
 * Absolute, mixed and uncertain rules remain intact for the normal rules gate. */
export function applicableMemoryRules<T extends {title:string;content:string}>(rules:T[],metadata:Record<string,unknown>):T[]{
 const quotes=Array.isArray(metadata.evidence)?metadata.evidence.filter((q):q is string=>typeof q==='string'):[];
 const turns=Array.isArray(metadata.contextTurns)?metadata.contextTurns as Array<{role:string;content:string}>:[];
 const grounded=quotes.length>0&&quotes.every(q=>turns.some(t=>t.role==='user'&&t.content.includes(q)));
 if(!grounded)return rules;
 return rules.filter(rule=>{
  const text=rule.title+'\n'+rule.content;
  const conditional=/(?:未经|未得到|没有得到).{0,18}确认/u.test(text)&&/(?:只有|只要)[\s\S]{0,100}(?:明确说过|确认过|可靠来源)/u.test(text);
  // The known provenance-only heading is not a topic ban. Any additional
  // prohibition in the body stays in the normal rules gate, including mixed rules.
  const restrictions=(rule.title.replace(/^(?:[一二三四五六七八九十百\d]+[、.．]\s*)?(?:明确)?不要擅自写入长期记忆(?:的内容)?$/u,'')+'\n'+rule.content);
  const absolute=/(?:永不|永远|无论|任何情况下)|(?:即使|即便)[\s\S]{0,35}(?:确认|说过)|(?:不要|不得|禁止|不许|不准|不可|不能|不允许|不希望|请勿|勿|别|不).{0,10}(?:记录|保存|写入|记住|记下|存储|存下|存)/u.test(restrictions);
  return !conditional||absolute;
 });
}

export function parseMemoryWritePermission(raw: string): { allow: boolean; reason: string } {
  const value: unknown = JSON.parse(raw.trim());
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("规则判定不是 JSON 对象");
  const record = value as Record<string, unknown>;
  if (typeof record.allow !== "boolean" || typeof record.reason !== "string" || !record.reason.trim()) {
    throw new Error("规则判定缺少严格的 allow 布尔值或 reason");
  }
  return { allow: record.allow, reason: record.reason.trim() };
}

export function parseImportedMemoryCards(raw: string): OrganizedMemoryCard[] {
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    const unique = new Map<string, OrganizedMemoryCard>();
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const basicCard = {
        title: typeof record.title === "string" ? cleanMemoryTitle(record.title) : "",
        content: typeof record.content === "string" ? record.content.trim() : "",
      };
      if (!isChineseMemoryCard(basicCard)) continue;
      const kind = resolveMemoryKind(basicCard, record.kind);
      const semantics=parseMemorySemantics(record);
      const card = { ...basicCard, kind, ...(Object.keys(semantics).length?{semantics}:{}) };
      unique.set(normalizeMemoryIdentity(card.content), card);
    }
    return [...unique.values()].slice(0, 12);
  } catch {
    return [];
  }
}

export function shouldConsiderLongTermMemory(user: string): boolean {
  const text = user.trim();
  if (!text) return false;
  const transient = TRANSIENT_MEMORY_PATTERNS.some((pattern) => pattern.test(text));
  const durableMeaning = /(?:长期|持续|兴趣|习惯|偏好|研究|领域|行业|方法|原则|以后.{0,30}(?:问|回答|说|讲)|(?:回答|报时|说话).{0,16}(?:方式|格式))/u.test(text);
  if (transient && !durableMeaning) return false;
  if (EXPLICIT_MEMORY_PATTERN.test(text)) return true;
  return true;
}

export function isChineseMemoryCandidate(value: string): boolean {
  const text = value.trim();
  if (text.length < 4 || text.length > 160) return false;
  if (!shouldConsiderLongTermMemory(text)) return false;
  const chinese = text.match(/[\u3400-\u9fff]/g)?.length || 0;
  const latin = text.match(/[A-Za-z]/g)?.length || 0;
  return chinese >= 4 && chinese * 2 >= latin;
}

export function parseChineseMemoryCandidates(raw: string): string[] {
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(isChineseMemoryCandidate))].slice(0, 8);
  } catch {
    return [];
  }
}

export type DreamMemoryCandidate = { semantics?: Record<string, unknown>; memory: string; evidence: string[]; kind: Exclude<MemoryKind, "rule"> };

export function parseDreamCandidateRecords(raw: string, userTexts: string[]): DreamMemoryCandidate[] {
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    const userCorpus = userTexts.join("\n");
    const records = parsed.flatMap((item): DreamMemoryCandidate[] => {
      if (!item || typeof item !== "object") return [];
      const record = item as Record<string, unknown>;
      const memory = typeof record.memory === "string" ? record.memory.trim() : "";
      const card = parseMemoryCardText(memory);
      const inferredKind = classifyMemoryKind(card);
      if (inferredKind === "rule" || record.kind === "rule") return [];
      const kind = record.kind === "fact" || record.kind === "preference" || record.kind === "interaction"
        ? record.kind
        : inferredKind;
      const evidence = Array.isArray(record.evidence)
        ? record.evidence.filter((value): value is string => typeof value === "string")
        : [];
      const confidence = String(record.confidence || "").toLowerCase();
      const groundedEvidence = evidence.filter((quote) =>
        quote.trim().length >= 2
        && userCorpus.includes(quote.trim())
        && shouldConsiderLongTermMemory(quote));
      return isChineseMemoryCandidate(memory)
        && groundedEvidence.length > 0
        && !hasUnsupportedCommitment(memory, groundedEvidence)
        && (confidence === "high" || confidence === "高")
        ? [{ memory, evidence: [...new Set(groundedEvidence.map((quote) => quote.trim()))], kind, ...(Object.keys(parseMemorySemantics(record)).length?{semantics:parseMemorySemantics(record)}:{}) }]
        : [];
    });
    const unique = new Map<string, DreamMemoryCandidate>();
    for (const record of records) unique.set(normalizeMemoryIdentity(record.memory), record);
    return [...unique.values()];
  } catch {
    return [];
  }
}

export function parseDreamCandidates(raw: string, userTexts: string[]): string[] {
  return parseDreamCandidateRecords(raw, userTexts).map((item) => item.memory);
}


/** Parsing failures and rejected evidence are audit results, never a successful empty extraction. */
export function auditDreamCandidates(raw: string, userTexts: string[]): { candidates: DreamMemoryCandidate[]; rejected: number; issues: MemoryWriteIssue[] } {
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) throw new Error("记忆抽取结果不是 JSON 数组");
  const parsed: unknown = JSON.parse(match[0]);
  if (!Array.isArray(parsed)) throw new Error("记忆抽取结果不是 JSON 数组");
  const validated = parsed.flatMap(item => parseDreamCandidateRecords(JSON.stringify([item]), userTexts));
  const unique = new Map(validated.map(item => [normalizeMemoryIdentity(item.memory), item]));
  const issues: MemoryWriteIssue[] = parsed.flatMap((item,index) => {
    if(parseDreamCandidateRecords(JSON.stringify([item]),userTexts).length) return [];
    const r=item && typeof item==='object'?item as Record<string,unknown>:{};
    const evidence=Array.isArray(r.evidence)?r.evidence.filter((q):q is string=>typeof q==='string'):[];
    const confidence=String(r.confidence||'').toLowerCase();
    const code=typeof r.memory!=='string' || !isChineseMemoryCandidate(r.memory)?'invalid_candidate':
      !evidence.length?'missing_evidence':!evidence.every(q=>userTexts.some(t=>t.includes(q.trim())))?'ungrounded_evidence':
      !['high','高'].includes(confidence)?'low_confidence':hasUnsupportedCommitment(String(r.memory),evidence)?'unsupported_commitment':'invalid_candidate';
    const reasons:Record<string,string>={invalid_candidate:'抽取的内容还不是完整、可保存的中文记忆',missing_evidence:'没有找到明确的用户原话和保存对象',ungrounded_evidence:'候选内容的引用无法对应用户原话',low_confidence:'目前不能确定应保存的确切含义',unsupported_commitment:'原话没有证明约定、承诺或事情已经完成'};
    return [{code,reason:reasons[code],candidateId:String(index),question:'请把希望保存的具体内容完整说一遍，并说明对象或事情目前的状态？'}];
  });
  return { candidates: [...unique.values()], rejected: parsed.length - validated.length, issues };
}

/** Concrete deterministic validation diagnostics; never relaxes the existing gate. */
export function memoryWriteProblem(card: OrganizedMemoryCard, metadata: Record<string,unknown>): MemoryWriteIssue | undefined {
 if(validateMemoryWrite(card,metadata))return undefined;
 const evidence=Array.isArray(metadata.evidence)?metadata.evidence.filter((q):q is string=>typeof q==='string'):[];
 const q=evidence.join('\n');const turns=Array.isArray(metadata.contextTurns)?metadata.contextTurns as Array<{role:string;content:string}>:[];
 if(!isChineseMemoryCard(card))return {code:'invalid_candidate',reason:'卡片缺少完整中文内容或超出长度限制'};
 if(!evidence.length)return {code:'missing_evidence',reason:'没有找到用户原话，无法确定要保存的对象'};
 if(evidence.some(q=>!turns.some(t=>t.role==='user' && t.content.includes(q))))return {code:'ungrounded_evidence',reason:'引用不能逐字对应用户本人原话'};
 const fidelity=sourceFidelityProblem(card,metadata);if(fidelity)return {code:'evidence_scope',reason:fidelity};
 if(hasUnsupportedCommitment(card.content,evidence) || ['completed','confirmed'].includes(String(metadata.commitmentState)) || metadata.progress==='completed')return {code:'unsupported_commitment',reason:'原话尚不能证明双方已约定、已承诺或事情已经实际完成'};
 if(/(?:假如|假设|如果我|要是我)/u.test(q))return {code:'hypothetical_scope',reason:'假设内容不能写成已经发生的现实事实'};
 if(/(?:故事里|小说里|角色扮演|虚构)/u.test(q))return {code:'fictional_scope',reason:'故事或角色设定不能写成现实身份或经历'};
 if(/(?:朋友说|转述|引用)/u.test(q))return {code:'quoted_scope',reason:'转述的内容不能直接写成用户自己的事实'};
 if(/(?:不喜欢|讨厌|不要|不想|没有|还没|不再)/u.test(q))return {code:'negation_scope',reason:'候选遗漏或改变了原话中的否定或尚未完成状态'};
 if(/(?:只有|除非|当.{1,12}时|才)/u.test(q))return {code:'condition_scope',reason:'候选没有完整保留用户原话的适用条件'};
 return {code:'evidence_scope',reason:'候选的主语、对象或适用范围没有得到原话完整支持'};
}
