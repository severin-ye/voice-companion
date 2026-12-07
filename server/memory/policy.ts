import { parseMemoryCardText } from './cards.js';
import type { MemoryRecord, MemorySource } from './evidence.js';

/** Keep preserved historical material out of active interaction with a confirmed minor role. */
export function sexualizedRoleMemory(text:string):boolean {
  return /侍寝/u.test(text)||/(?:语音陪伴助手|助手|角色|我|亲密互动)/u.test(text)&&/(?:性交|口交|做爱|射在|体内|裸体|脱光|先用手|透.{0,8}睡[衣裙]|性行为)/u.test(text);
}

/** Keyword fallback requires a meaningful phrase, never a shared Chinese character. */
export function memoryRelevance(query: string, memory: string): number {
  const clean = (s: string) => s.toLowerCase().replace(/(?:用户|语音陪伴助手|请问|记得|记忆|什么|怎么|怎样|我的|你的|我们|你们|是否|还有|关于|之前|现在|以前|后来|已经|最近|一直|长期|研究|喜欢)/gu, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ');
  const text = clean(parseMemoryCardText(memory).content);
  const tokens = clean(query).split(/\s+/u).filter(Boolean);
  let matches = 0, total = 0;
  for (const token of tokens) {
    if (/\p{Script=Han}/u.test(token)) {
      if (token.length === 1) { total++; if (text.includes(token) && query.trim().length === 1) matches++; continue; }
      for (let i = 0; i < token.length - 1; i++) { total++; if (text.includes(token.slice(i, i + 2))) matches++; }
    } else { total++; if (text.split(/\s+/u).includes(token)) matches++; }
  }
  return total ? matches / total : 0;
}

export function validSources(value: unknown): MemorySource[] {
  return Array.isArray(value) ? value.filter((s): s is MemorySource => Boolean(s && s.role === 'user' && typeof s.quote === 'string' && s.quote.trim() && typeof s.original === 'string' && s.original.includes(s.quote))) : [];
}

export function allowedMemoryUse(category: unknown): string {
  return category === 'communication_preference' ? 'communication_style'
    : category === 'current_concern' ? 'dated_concern'
    : category === 'story' ? 'story_continuation'
    : category === 'plan' ? 'plan_context'
    : category === 'rule' ? 'memory_processing_only' : 'factual_context';
}

export const priorityWeight: Record<MemoryRecord['priority'], number> = { P0: .18, P1: .12, P2: .06, P3: 0 };
export const priorityTextBudget: Record<MemoryRecord['priority'], number> = { P0: 1800, P1: 1600, P2: 1200, P3: 800 };

/** A reviewed action result may use its own verb (returned, submitted, attended).
 * A model label alone, a question, a future wish, or a negated result is never completion evidence. */
export function completionSupported(quote: string, metadata: Record<string, unknown>): boolean {
  if (/[？?]|(?:了吗|了么|是不是|是否|有没有|难道)/u.test(quote)
    || /(?:还没|尚未|没有|未曾|没能|并未|不曾)/u.test(quote)
    || /(?:希望|但愿|假如|假设|如果|打算|计划|准备|将要|明天|下周|以后).{0,30}(?:完成|做完|回来|提交|上完|结束)/u.test(quote)) return false;
  if (/(?:已经完成|完成了|做完了|已经做到|办妥了)/u.test(quote)) return true;
  return metadata.semanticReviewed === true && (metadata.progress === 'completed' || metadata.commitmentState === 'completed')
    && /(?:已经|已).{1,32}(?:了|完|结束|到)|[^。！？!?]{1,24}(?:完了|结束了|回来了|交了|好了)/u.test(quote);
}

export function planState(metadata: Record<string, unknown>, sources: MemorySource[], previous?: MemoryRecord): Pick<MemoryRecord, 'commitmentState'|'progress'> {
  if (metadata.status === 'historical' || metadata.status === 'superseded') return {commitmentState:previous?.commitmentState || (metadata.commitmentState as MemoryRecord['commitmentState']) || 'requested',progress:'superseded'};
  const signature = (s:MemorySource) => JSON.stringify([s.sessionId,s.turnId,s.sourceVersion,s.quote,s.original]);
  const oldSources = new Set((previous?.sources || []).map(signature));
  const fresh = validSources(sources).filter(s => !oldSources.has(signature(s)));
  if (previous && !fresh.length) return {commitmentState:previous.commitmentState || 'requested',progress:previous.progress || (previous.commitmentState === 'completed' ? 'completed' : 'unknown')};
  const currentText = typeof metadata.currentUserText === 'string' ? metadata.currentUserText : '';
  const current = currentText ? fresh.filter(s => currentText.includes(s.quote)) : fresh;
  const q = (current.length ? current : fresh).map(s => s.quote).join('\n');
  const completed = completionSupported(q, metadata);
  const statement = !/[？?]|(?:了吗|了么|是否|是不是|有没有|假如|假设|如果)/u.test(q);
  const cancelled = statement && /(?:取消|撤销|不去了|不再做|作废)/u.test(q) && !/(?:别|不|不要|没有|没|未).{0,4}(?:取消|撤销|作废)/u.test(q);
  const rescheduled = statement && /(?:改到|改为|改期|推迟到|延后到|提前到)/u.test(q) && !/(?:别|不|不要|没有|没|未).{0,4}(?:改到|改为|改期|推迟|延后|提前)/u.test(q);
  const confirmed = statement && /(?:约好|约定|答应|承诺|说定)/u.test(q) && !/(?:请|希望|想让|能不能|可以|不|没|未).{0,8}(?:约定|约好|答应|承诺)/u.test(q);
  const proposed = statement && /(?:计划|打算|准备)/u.test(q) && !/(?:不|没|未).{0,4}(?:计划|打算|准备)/u.test(q);
  const intention = metadata.commitmentState;
  const commitmentState: MemoryRecord['commitmentState'] = cancelled || rescheduled ? intention === 'confirmed' && confirmed ? 'confirmed' : 'planned' : completed ? 'completed'
    : intention === 'confirmed' && (!q || confirmed) ? 'confirmed'
    : intention === 'requested' ? 'requested'
    : intention === 'planned' || proposed ? 'planned'
    : confirmed ? 'confirmed' : previous?.commitmentState || 'requested';
  const newIntention = proposed || confirmed || (intention === 'requested' || intention === 'planned') && intention !== previous?.commitmentState;
  const progress: MemoryRecord['progress'] = cancelled ? 'cancelled' : rescheduled ? 'rescheduled' : completed ? 'completed'
    : /(?:正在做|正在进行|开始了|已经开始|进行中)/u.test(q) ? 'in_progress'
    : metadata.progress === 'superseded' ? 'superseded'
    : newIntention ? 'unknown' : previous?.progress || 'unknown';
  return { commitmentState, progress };
}
