import type { MemoryWriteReceipt } from "./memory-write.js";
import {memoryConversationFeedback,pendingMemoryConversationFeedback} from './memory-write.js';
/** Existing foreground receipt wait ceiling, shared by preparation and acknowledgement. */
export const MEMORY_RECEIPT_WAIT_MS = 8_000;
const completion = /(?:(?:我|我|语音陪伴助手)[^<>，,：:。！？!?；;\n]{0,24}?(?:已经|已|记住了|记下了|保存了|存好了)|(?:已经|已)(?:经)?(?:帮(?:你|用户))?)(?:[^<>，,：:。！？!?；;\n]{0,24}?(?:记住|记下|保存|存进|存入|写入|记好|存好))[^<>。！？!?；;\n]*|(?:我|我)?(?:记住|记下|保存|存好|记好)(?:了|好了)[^<>。！？!?；;\n]*/gu;
function claimsCompletion(sentence: string): boolean {
 const plain = sentence.replace(/<(action|voice)>[\s\S]*?(?:<\/\1>|$)/gu, "").replace(/[“「『‘"][^”」』’"]*(?:[”」』’"]|$)/gu, "");
 // Negation, conditions and past-time cues qualify their own clause, not later assertions.
 return plain.split(/[，,：:]/u).some(clause => {
  completion.lastIndex = 0;
  const matches = [...clause.matchAll(completion)];
  return matches.some(match => {
   const verb = match[0].search(/记住|记下|保存|存进|存入|写入|记好|存好/u);
   const localPrefix = clause.slice(0, match.index! + Math.max(0, verb));
   if (/(?:如果|假如|要是|等到|尚未|还没|没有|并未|未曾|不会|不能|不要|别说)/u.test(localPrefix)) return false;
   if (/(?:上次|以前|之前|那时|当时|昨天|早就|曾经)/u.test(localPrefix) && !/(?:这次|刚刚|刚才|现在)/u.test(localPrefix)) return false;
   return !/[吗么][。！？!?；;\n]*$/u.test(clause);
  });
 });
}
/** Replace grammatical clauses atomically, keeping structured action/voice data.
 * Verb-only substitution can strand a subject or adverb before the receipt. */
function claimsUncertainSave(sentence:string):boolean {
 const plain=sentence.replace(/<(action|voice)>[\s\S]*?(?:<\/\1>|$)/gu,'').replace(/[“「『‘"][^”」』’"]*(?:[”」』’"]|$)/gu,'');
 return plain.split(/[，,：:]/u).some(clause=>!/(?:如果|假如|要是|等到|以后|下次|上次|以前|之前|昨天)/u.test(clause)
  &&/(?:保存|写入|存入|存进|记住)[^。！？!?；;\n]{0,32}(?:未确认|不确定|不能确认|无法确认|没法确认|未能确认|尚不清楚|还不清楚)|(?:未确认|不确定|不能确认|无法确认|没法确认)[^。！？!?；;\n]{0,32}(?:保存|写入|存入|存进)/u.test(clause));
}
function replaceMemoryClauses(sentence:string,replacement:string|(()=>string),matches:(text:string)=>boolean=claimsCompletion):string {
 const tagged=/<(action|voice)>[\s\S]*?<\/\1>/gu;
 const ranges=[...sentence.matchAll(tagged)].map(match=>[match.index!,match.index!+match[0].length]);
 const parts:string[]=[];let start=0;
 for(let i=0;i<sentence.length;i++)if(/[，,：:]/u.test(sentence[i])&&!ranges.some(([a,b])=>i>=a&&i<b)){
  parts.push(sentence.slice(start,i),sentence[i]);start=i+1;
 }
 parts.push(sentence.slice(start));let replaced=false;
 const retainedTags=(part:string)=>[...part.matchAll(tagged)].map(match=>match[0]).join('');
 const result:string[]=[];let previousInjected=false;
 for(let index=0;index<parts.length;index+=2){
  const part=parts[index];
  if(!matches(part)){
   if(index>0&&result.length){
    const separator=parts[index-1];
    result.push(previousInjected&&/[:：]/u.test(separator)?(/[。！？!?；;\n]$/u.test(result.at(-1)||'')?'':'。'):separator);
   }
   result.push(part);previousInjected=false;continue;
  }
  replaced=true;
  const value=typeof replacement==='function'?replacement():replacement;
  previousInjected=Boolean(value);
  const tags=retainedTags(part);
  if(value){if(index>0&&result.length)result.push(parts[index-1]);result.push(tags+value+(/[。！？!?；;\n]$/u.test(value)?'':part.match(/[。！？!?；;\n]+$/u)?.[0]||''));}
  else {
   // Remove the clause and its joining comma, retaining presentation markup.
   if(tags)result.push(tags);
   const ending=part.match(/[。！？!?；;\n]+$/u)?.[0];
   if(ending&&result.some(text=>text.replace(tagged,'').trim()))result.push(ending);
  }
 }
 return replaced?result.join('').replace(/[，,：:]\s*(?=[。！？!?；;\n])/gu,''):retainedTags(sentence)+(typeof replacement==='function'?replacement():replacement)+'。';
}
/** Holds a possible acknowledgement prefix, while ordinary text keeps streaming. */
export async function* guardMemoryAcknowledgements(
 deltas: AsyncIterable<string>, confirm?: () => Promise<MemoryWriteReceipt>, assess?: (reply:string)=>Promise<boolean>,
 options?: { feedback?: string; feedbackOnly?: boolean; resolveFeedback?:()=>Promise<string|undefined> },
): AsyncGenerator<string> {
 let pending = ""; let receipt: Promise<MemoryWriteReceipt | undefined> | undefined; let assessments=0;
 const suppliedFeedback=options?.feedbackOnly&&options.resolveFeedback
  ? (await options.resolveFeedback()) ?? options.feedback : options?.feedback;
 const feedback = suppliedFeedback?.replace(/</gu, '＜').replace(/>/gu, '＞').trim();
 if(feedback&&options?.feedbackOnly){yield feedback;return;}
 let feedbackDelivered = false; let confirmationPending = false;
 const pendingParts=feedback&&(/^(?:关于「[^\n]{1,200}」，)?我还在核对，暂时还不能说已经记下。用户不用重说，咱们接着聊。$/u.test(feedback)||/^原话已保留，(?:记忆|本次要保存的“[^”\n]{1,200}”)仍在处理，尚未确认保存结果。不用重复说，可以继续聊天。$/u.test(feedback))
  ? feedback.match(/[^。！？!?；;\n]+[。！？!?；;\n]?/gu)?.map(part=>part.trim()).filter(Boolean)??[]:[];
 const deliveredPendingParts=new Set<string>();let canonicalPendingStarted=false;
 let guardedReceipt: string | undefined;
 const currentSourceStatus=(text:string):boolean=>{
  const plain=text.replace(/<(action|voice)>[\s\S]*?(?:<\/\1>|$)/gu,'').replace(/[“「『‘"][^”」』’"]*(?:[”」』’"]|$)/gu,'');
  if(/(?:如果|假如|要是|等到|以后|下次|上次|以前|之前|昨天)/u.test(plain))return false;
  return claimsCompletion(text)||claimsUncertainSave(text)||/(?:未能|不能|无法|没有|尚未|还没|未)[^。！？!?；;\n]{0,24}(?:确认保存|保存成功|保存|写进长期记忆|写入|回执)|(?:保存状态|保存结果)[^。！？!?；;\n]{0,12}(?:未确认|尚未确认|不确定)/u.test(plain);
 };
 const nextReceipt=()=>{if(feedbackDelivered)return '';feedbackDelivered=true;return guardedReceipt!;};
 const protect = async (sentence: string) => {
  const context = sentence;
  const canonical=sentence.trim();
  if(pendingParts.includes(canonical)){
   if(deliveredPendingParts.has(canonical)||feedbackDelivered&&!canonicalPendingStarted)return '';
   deliveredPendingParts.add(canonical);
   if(canonical===pendingParts[0]){feedbackDelivered=true;canonicalPendingStarted=true;}
   return sentence;
  }
  // Only suppress status clauses for this response's already resolved receipt.
  // Ordinary repetitions and distinct successful writes remain untouched.
  if(guardedReceipt&&currentSourceStatus(context))return replaceMemoryClauses(context,nextReceipt,currentSourceStatus);
  // Older conversation history may already contain a leaked diagnostic. Do not
  // echo its machine fields or the retired generic correction question again.
  if(feedback && /nonSexualRoleOnly|source_uncertain|provider_failure|candidateContent|你希望我具体改正哪一处/u.test(context)) {
   if(feedbackDelivered)return '';feedbackDelivered=true;return `${feedback}\n`;
  }
  // A persisted receipt is authoritative for denials as well as success claims.
  // Otherwise the user hears "not saved" followed by a contradictory receipt.
  const plain=context.replace(/[“「『‘"][^”」』’"]*(?:[”」』’"]|$)/gu, "");
  if(feedback&&claimsUncertainSave(context)){
   const corrected=replaceMemoryClauses(context,feedbackDelivered?'':feedback,claimsUncertainSave);
   feedbackDelivered=true;return corrected;
  }
  // Existing-memory wording can also contradict this turn's authoritative
  // receipt (including a still-pending correction). Do not let its stale
  // contents escape merely because it avoids the verb "saved".
  if(feedback&&/(?:记着|牢记着|(?:我|我).{0,8}记得|(?:一直|已经|早就).{0,12}(?:记忆里|记忆中|那些话里))/u.test(plain)){
   if(feedbackDelivered)return '';feedbackDelivered=true;return `${feedback}\n`;
  }
  const deniedCurrentSave=/(?:尚未|还没|没有|未能|不能|无法|没法|未|未曾)[^。！？!?；;\n]{0,24}(?:记住|记下|保存|存进|存入|写入|记好|存好)|(?:再说一次|重新说|重复).{0,24}(?:记住|保存|写入)/u.test(plain)
    && !/(?:上次|以前|之前|那时|当时|昨天)/u.test(plain);
  if(feedback&&deniedCurrentSave){if(feedbackDelivered)return '';feedbackDelivered=true;return `${feedback}\n`;}
  let claimed=claimsCompletion(context);
  // A durable-storage claim may need semantic adjudication; ordinary affection
  // and known receipts do not need another serial model call. Obvious positive
  // completion claims remain fail-closed without asking a model to waive them.
  const possibleDurableClaim=/(?:长期记忆|记忆库|(?:记忆|记录)[里中]|存进|存入|写入|保存|存好|记好|牢记)/u.test(context);
  const durableClauses=plain.split(/[，,：:]/u).filter(clause=>/(?:长期记忆|记忆库|(?:记忆|记录)[里中]|存进|存入|写入|保存|存好|记好|牢记)/u.test(clause));
  const futureIntention=durableClauses.length>0&&durableClauses.every(clause=>
   /(?:想|希望|打算|准备|计划|会|将|就|愿意)(?:先|再)?(?:(?:帮|替)(?:你|用户))?(?:把[^，,：:。！？!?；;\n]{1,24})?(?:记住|记下|保存|存进|存入|写入|记好|存好)/u.test(clause));
  if(!claimed&&assess&&possibleDurableClaim&&!futureIntention){try{claimed=assessments++<8?await assess(context):true;}catch{claimed=true;}}
  if (!claimed) return sentence;
  if(feedback){if(feedbackDelivered)return '';feedbackDelivered=true;return `${feedback}\n`;}
  receipt ||= (async () => {
   let timer: ReturnType<typeof setTimeout> | undefined;
   try {
    return await Promise.race([Promise.resolve().then(() => confirm?.()), new Promise<undefined>(resolve => { timer = setTimeout(() => { confirmationPending = true; resolve(undefined); }, MEMORY_RECEIPT_WAIT_MS); })]);
   } catch { return undefined; } finally { if (timer) clearTimeout(timer); }
  })();
  const saved = await receipt;
  const mixed = saved && [saved.written, saved.existing, saved.rejected, saved.failed].filter(n => n > 0).length > 1;
  if (!mixed && saved?.status === "written" && saved.written > 0 && !saved.failed && !saved.rejected&&!/长期记忆|记忆库|写入/u.test(plain)) return sentence;
  const replacement = feedback ? (feedbackDelivered ? '这件事仍以前面说的为准' : feedback) : saved?memoryConversationFeedback(saved):confirmationPending?pendingMemoryConversationFeedback():'这件事我还不能确认记下了，用户先别当我已经记住。';
  if (feedback) feedbackDelivered = true;
  guardedReceipt=replacement;
  return replaceMemoryClauses(sentence,nextReceipt,currentSourceStatus);
 };
 for await (const delta of deltas) {
  pending += delta;
  let end: number;
  while ((end = pending.search(/[。！？!?；;\n]/u)) >= 0) {
   const sentence = pending.slice(0, end + 1); pending = pending.slice(end + 1);
   yield await protect(sentence);
  }
  // Commit a whole sentence atomically: a later storage claim cannot replace
  // text after an already-emitted grammatical prefix. Voice synthesis already
  // consumes natural clauses, so this avoids corrupted speech, not a draft pass.
 }
 if (pending) yield await protect(pending);
 // A memory request needs a receipt even when the model merely says "明白".
 // The supplied feedback has already been persisted; do not start another write.
 if (feedback && !feedbackDelivered) yield `\n${feedback}`;
}
