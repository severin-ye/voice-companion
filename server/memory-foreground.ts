import type { MemoryWriteReceipt } from '../shared/memory-write.js';
import {pendingMemoryConversationFeedback} from '../shared/memory-write.js';
import {isExplicitMemoryRequest,isMemoryStatusQuestion} from './memory/rules.js';

export type PreparedMemory = {receipt?:MemoryWriteReceipt;feedback?:string;systemContext?:string;completion?:Promise<PreparedMemory>};

export function receiptPreferenceStatement(userText:string):string|undefined {
  // Only a concrete first-person statement followed by a sole save request.
  // Questions, quotations and extra instructions must keep the conversation path.
  const statement=userText.trim().match(/^(我(?:(?:[^，,。！？!?；;\n“”「」『』"：:]{1,16})时)?(?:不?喜欢|更喜欢|偏好|习惯|每天|通常|一般)[^，,。！？!?；;\n“”「」『』"：:]{1,160})[，,。\s]+(?:请你|请|你|帮我)?记住这个(?:偏好|习惯)[。！!\s]*$/u)?.[1];
  if(statement&&!/(?:请|帮我|给我|告诉我|推荐|翻译|解释|回答|能否|是否|为什么|怎么|什么|吗|么|记住|保存)/u.test(statement))return statement;
  return undefined;
}

/** A bare save/status command has no separate topic for the model to answer.
 * Its answer must come from the receipt, not from old conversational memories. */
export function memoryReceiptOnly(userText:string,prepared:PreparedMemory|undefined):boolean {
  if(!prepared?.feedback)return false;
  if(receiptPreferenceStatement(userText))return true;
  const text=userText.replace(/[\s，,。！!?？]/gu,'');
  // Match the entire status utterance. Quoted text, translation requests and a
  // second task must never be swallowed by this receipt shortcut.
  const lead='(?:(?:所以|那么|那|嗯|现在|目前|刚才|这次|你|到底|已经|真的|还))*';
  const object='(?:(?:这|那)(?:件事(?:情)?|条(?:记忆|要求|规则)?|个(?:事(?:情)?)?|段(?:话)?)|刚才那句话)?';
  const action='(?:记住|记下|保存|写入|存入|存进(?:去)?|记到)';
  if(new RegExp(`^${lead}${object}(?:已经|到底|真的)?${action}(?:成功)?(?:了没有|没有|了吗|了么|了没|没|吗|么)(?:呀|啊|呢)?$`,'u').test(text)
    ||new RegExp(`^${lead}${object}(?:是否|有没有|是不是)(?:已经|成功)?${action}(?:了|成功)?(?:呀|啊|呢)?$`,'u').test(text)
    ||new RegExp(`^${lead}(?:记忆|保存)(?:进度|状态|结果)(?:怎么样|如何|怎样|是什么|呢)?$`,'u').test(text))return true;
  return /^(?:(?:嗯|那|好|请|你|帮我|给我))*(?:把|将)?(?:这件事(?:情)?|这个(?:事(?:情)?)?|这段(?:话)?|这条(?:要求|规则)?|刚才(?:那句话|那条要求)?)(?:给我|帮我)?(?:牢牢|好好)?(?:记住|记下来|保存)(?:了|吧|下来)?$/u.test(text)
    || /^(?:你|你到底|那你)?(?:记住|记下|保存)(?:了没有|没有|了吗|了么|了没|没|没有呀|没呀)(?:呀|啊)?$/u.test(text);
}

/** Keep immediately available clarification/receipts, but do not put a durable
 * network operation ahead of the answer. The owning memory service continues
 * processing and persists its receipt even after this foreground handoff. */
export async function prepareMemoryForConversation(
  prepare: (() => Promise<PreparedMemory>) | undefined,
  signal?: AbortSignal,
  userText?: string,
): Promise<PreparedMemory | undefined> {
  signal?.throwIfAborted();
  if (!prepare) return undefined;
  const preference=userText?receiptPreferenceStatement(userText):undefined;
  const needsFeedback=userText===undefined||isMemoryStatusQuestion(userText)||memoryReceiptOnly(userText,{feedback:'pending'})
    ||isExplicitMemoryRequest(userText)&&!/^(?:请)?(?:翻译|引用|转述|创作|写(?:一|个|段|篇))/u.test(userText.trim());
  let handoff: ReturnType<typeof setImmediate> | undefined;
  let abort: (() => void) | undefined;
  const completion = Promise.resolve().then(prepare);
  try {
    return await Promise.race([
      completion,
      new Promise<PreparedMemory>((resolve, reject) => {
        abort = () => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        signal?.addEventListener('abort', abort, {once:true});
        // Give synchronous and microtask-only preparation its actual result.
        // Network-backed work remains pending; this is not a write deadline.
        handoff = setImmediate(() => resolve({
          completion,
          ...(needsFeedback?{feedback:pendingMemoryConversationFeedback(preference)}:{}),
          systemContext: '本轮记忆核对仍在后台处理，没有最终保存回执。正常回应当前话题，当前用户明确给出的纠正优先于旧记忆用于理解；尚待确认的来源仍不得当作确定事实。不声称已保存、已记住或保存失败，不让用户重复确认。保存结果以实际回执为准。',
        }));
      }),
    ]);
  } finally {
    if (handoff) clearImmediate(handoff);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

/** Receipt-only turns use an already available authoritative result, otherwise
 * immediately acknowledge the concrete request. Optional diagnostic waits and
 * cancellation never cancel the durable operation. */
export async function resolveMemoryFeedback(prepared:PreparedMemory|undefined,signal?:AbortSignal,waitMs=0):Promise<string|undefined> {
  signal?.throwIfAborted();
  if(!prepared?.completion)return prepared?.feedback;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let abort:(()=>void)|undefined;
  try {
    const resolved=await Promise.race([
      prepared.completion.catch(()=>undefined),
      new Promise<undefined>((resolve,reject)=>{
        timer=setTimeout(()=>resolve(undefined),waitMs);
        abort=()=>reject(signal?.reason??new DOMException('Aborted','AbortError'));
        signal?.addEventListener('abort',abort,{once:true});
        if(signal?.aborted)abort();
      }),
    ]);
    signal?.throwIfAborted();
    return resolved?.feedback?.trim()?resolved.feedback:prepared.feedback;
  } finally {
    if(timer)clearTimeout(timer);
    if(abort)signal?.removeEventListener('abort',abort);
  }
}
