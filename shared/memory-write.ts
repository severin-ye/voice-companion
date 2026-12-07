/** Narrow conversational intent only; source and write gates still run in the writer. */
export function resolveContextualPreferenceCorrection(userText:string,history:readonly {role:string;content:string;recognition?:{status:string}}[]=[],currentStatus?:'clear'|'pending'):{value:string;previousUserStatement:string}|undefined {
 if(currentStatus==='pending')return;
 const excluded=/引用|翻译|转述|台词|假设|假如|如果要|倘若|也许|可能|搜索|查找|写作|写一|写个|创作|年龄|亲密|人设|所有者|owner|persona|intimacy|\bage\b|lock|锁|成年|未成年|角色|关系|称谓|称呼|岁|[「」“”"《》]/iu;
 if(excluded.test(userText))return;
 const change=userText.trim().match(/^(?:现在|这次|我现在)(?:换成|换为|改成|改为)([^，,；;。！？!?\r\n]{1,64}?)(?=[，,；;。]|$|\s*(?:请|麻烦)(?:你)?(?:更新|保存|记录|修改))/u);
 if(!change||!change[1].trim())return;
 const clauses=userText.trim().slice(change[0].length).split(/[，,；;。！？!?]/u).map(text=>text.trim()).filter(Boolean);
 const request=/^(?:请|麻烦)(?:你)?(?:更新|修改|保存|记录)(?:一下|这条|这个偏好)?$/u;
 const qualification=/^(?:(?:但|如果|若|要是)?(?:没|未|没有)(?:执行|更新|保存)?成功(?:就)?)?(?:别|不要)(?:说|声称)(?:已经|已)?(?:改好|更新|保存|记住)(?:了|成功)?$/u;
 if(!clauses.some(text=>request.test(text))||clauses.some(text=>!request.test(text)&&!qualification.test(text)))return;
 const users=history.filter(t=>t.role==='user');
 // A stored current row is excluded once, never search backwards across a new topic.
 if(users.at(-1)?.content.trim()===userText.trim()){
  if(users.at(-1)?.recognition?.status==='pending')return;
  users.pop();
 }
 const prior=users.at(-1);
 if(!prior||prior.recognition?.status==='pending'||excluded.test(prior.content)||/如果|[「」“”"《》]|[？?]/u.test(prior.content))return;
 if(!/^(?:以前|之前|上次|曾经)?我(?:以前|之前|上次)?(?:说过|提过)?(?:我)?(?:喜欢|不喜欢|偏好|习惯|爱用|常用)[^，,；;。！？!?\r\n]+[。！!]?$/u.test(prior.content.trim()))return;
 return {value:change[1].trim(),previousUserStatement:prior.content};
}
export type MemoryWriteIssue = { code: string; reason: string; question?: string; candidateId?: string; candidateContent?: string; retryable?: boolean; /** Real prior user turn, attached only by preparation. */ clarificationSource?: string };
export type MemoryWriteReceipt = {
  status: "written" | "existing" | "rejected" | "failed" | "empty";
  written: number; existing: number; rejected: number; failed: number;
  cardIds: string[]; reasons: string[]; issues?: MemoryWriteIssue[]; savedContents?: string[];
  /** Diagnostic history only; never model facts or spoken feedback. */
  extractionAudit?: {repairAttempted:boolean;initialRejected:number;uncovered:string[];initialClaimRejections?:unknown[]};
};
export function memoryWriteReceipt(counts: Partial<Omit<MemoryWriteReceipt, "status">> = {}): MemoryWriteReceipt {
 const result = { written: 0, existing: 0, rejected: 0, failed: 0, cardIds: [], reasons: [], ...counts };
 return { ...result, status: result.failed ? "failed" : result.rejected ? "rejected" : result.written ? "written" : result.existing ? "existing" : "empty" };
}
/** Only application-authored explanations cross into conversation output.
 * A structured model field is still untrusted diagnostic text. */
export function memoryWritePublicIssue(issue: MemoryWriteIssue): {reason:string;question?:string} {
 const explanations:Record<string,string>={
  asr_source_pending:'原话已保留，这条尚未作为确定事实保存',
  provider_failure:'这次记忆保存未完成，原请求已保留，无需重复说',
  invalid_provider_response:'这次记忆保存未完成，原请求已保留，无需重复说',
  unsupported_commitment:'尚不能确定这件事是愿望、约定还是已完成的经历',
  current_focus:'还不能确定这次希望保存的具体内容',
  missing_evidence:'没有明确对象，尚不能核实要保存的具体内容',
  empty_extraction:issue.retryable?'原话已保留，具体内容尚未完整提取，无需重复确认':'还没有明确要保存的具体内容',
  ungrounded_evidence:'这条内容尚不能由原话核实',
  invalid_candidate:'这条内容缺少明确对象',
 };
 const questions:Record<string,string>={unsupported_commitment:'这件事现在是希望去做、已经约好，还是已经实际完成？',current_focus:'你这次要保存的是刚才哪一句话？',missing_evidence:'你说的保存对象具体指哪件事？',empty_extraction:'你要我记住的“这个”具体指什么？',invalid_candidate:'这条内容缺少明确对象，你要保存的是谁或哪件事？'};
 const reason=explanations[issue.code] || '';
 if(!issue.question || issue.retryable || !questions[issue.code])return {reason};
 // This form is constructed only from the real preceding user turn by the
 // preparation path; arbitrary provider questions are never displayed.
 const question=issue.clarificationSource
  ? '你要保存的是你刚才说的「'+issue.clarificationSource.replace(/[\r\n]+/gu,' ').slice(0,400)+'」这条内容吗？'
  : questions[issue.code];
 return {reason,question};
}
export function memoryWriteFeedback(receipt: MemoryWriteReceipt): string {
 const issues=(receipt.issues || []).map(memoryWritePublicIssue);
 const content=(receipt.savedContents || []).map(s=>'「'+s.slice(0,200)+'」').join('、');
 const reasons=[...new Set(issues.map(i=>i.reason.replace(/[。；;\s]+$/u,'')).filter(Boolean))].slice(0,3).join('；');
 const question=issues.find(i=>i.question)?.question;
 const detail=[reasons,question].filter(Boolean).join('。');
 const partial=receipt.written || receipt.existing?`本次已保存${receipt.written}条、已有${receipt.existing}条${content?'：'+content:''}。`:'';
 if(receipt.failed) return `${partial}这次记忆保存未完成。${detail || '原请求已保留，可以稍后查询状态，无需重复说。'}`;
 if(receipt.rejected || receipt.status==='empty') return `${partial}这次尚未保存${partial?'全部':''}记忆。${detail?detail+'。':''}`;
 return receipt.written?'这次记忆已经保存'+(content?'：'+content:'')+'。':receipt.existing?'这条记忆已经存在'+(content?'：'+content:'')+'。':'';
}

/** Spoken wording follows the same receipt; diagnostic counts and issues stay intact. */
export function memoryConversationQuestion(issue:MemoryWriteIssue):string|undefined {
 return memoryWritePublicIssue(issue).question?.replace(/^你要保存的是/u,'用户要我记住的是').replace('保存对象','要记住的事');
}

export function memoryConversationFeedback(receipt:MemoryWriteReceipt):string {
 const content=(receipt.savedContents||[]).map(text=>'「'+text.slice(0,200)+'」').join('、');
 const question=(receipt.issues||[]).map(memoryConversationQuestion).find(Boolean);
 const clarification=(receipt.issues||[]).find(issue=>issue.code==='missing_evidence')?'没有明确对象，我还没法确定要记下的是哪件事。':'';
 const partial=receipt.failed||receipt.rejected;
 const saved=receipt.written?`我${partial?'这次记下了'+receipt.written+'件事':'已经记下了这件事'}${content?'：'+content:''}。`:'';
 const existing=receipt.existing?`我${partial?'本就记着其中'+receipt.existing+'件事':'记着这件事'}${!saved&&content?'：'+content:''}。`:'';
 const unfinished=partial?`${receipt.written||receipt.existing?'其余的事':'这件事'}，我这次没能记下。`:receipt.status==='empty'?'我还没能确定这次要记下的具体事情。':'';
 return [saved,existing,unfinished,clarification,question].filter(Boolean).join('');
}

export function pendingMemoryConversationFeedback(statement?:string):string {
 const subject=statement?`关于「${statement.replace(/[\r\n]/gu,' ').slice(0,200)}」，`:'';
 return `${subject}我还在核对，暂时还不能说已经记下。用户不用重说，咱们接着聊。`;
}
