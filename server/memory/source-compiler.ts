import { defaultPromptText } from "../../shared/prompt-runtime.js";
import type { DreamTurn } from './dream-evidence.js';
import { parseMemoryCardText } from './cards.js';
import { assistantContextAdoptionProblem, evidenceGuard, parseMemorySemantics, sourceFidelityProblem, sourcesFor } from './evidence.js';
import { sexualizedRoleMemory } from './policy.js';
import {assessMemoryAdmission, communicationContentSupported, communicationGuidance, isExplicitAdoption, saveObjectShell} from './admission.js';
export {assessMemoryAdmission} from './admission.js';

export type SourceClaim = {
  memory: string; kind: 'fact'|'preference'|'interaction'; evidence: string[];
  semantics: Record<string, unknown>;
  contextEvidence?: Array<{turnId: number|string; role: 'assistant'; quote: string}>;
};
export type SourceDisposition = {
  id: string; verdict: 'supported'|'replace'|'uncertain'|'obsolete'; claimIndexes: number[];
  reason: string; question?: string;
};
export type SourceCompilation = {
  claims: SourceClaim[]; dispositions: SourceDisposition[];
  questions: Array<{reason: string; question: string}>;
  rejectedClaims?: Array<{index:number;reason:string;candidate?:Pick<SourceClaim,'memory'|'kind'|'semantics'>}>;
};
const AGE_SCOPE_RULE=defaultPromptText("memory.age-scope");

export const SOURCE_COMPILATION_SYSTEM = defaultPromptText("memory.source-compilation", {AGE_SCOPE_RULE: AGE_SCOPE_RULE});

export const SOURCE_VERIFICATION_SYSTEM = defaultPromptText("memory.source-verification", {SOURCE_COMPILATION_SYSTEM: SOURCE_COMPILATION_SYSTEM});

/** Surface concrete adopted text as evidence, never as a generated fact. Only
 * concrete communication guidance with a valid later adoption is used. */
export function adoptedCommunicationAnchors(turns:DreamTurn[]) {
 const result:Array<{turnId:number|string;role:'assistant';quote:string;adoption:string}>=[];
 for(const t of turns){
  if(t.role!=='assistant'||t.id===undefined)continue;
  for(const quote of t.content.split(/\n\s*\n/u).map(s=>s.trim())){
   if(quote.length<8||quote.length>400||!communicationGuidance(quote)
     ||/(?:保存下来的|没留下|没记成|查不到|已(?:经)?保存|已经记住|搜到了|找到一份)/u.test(quote))continue;
   for(const user of turns){
    if(user.role!=='user'||!isExplicitAdoption(user.content))continue;
    const ref={turnId:t.id,role:'assistant' as const,quote};
    if(!assistantContextAdoptionProblem(ref,[user.content],turns)){result.push({...ref,adoption:user.content});break;}
   }
  }
 }
 return result;
}

/** A deictic save immediately following a confirmed correction and an assistant
 * explanation refers to that confirmed wording. Do not resurrect older wording
 * merely because it was repeated more often. Other topics remain unselected. */
export function currentAdoptedGuidance(turns:DreamTurn[],focus?:string) {
 if(!focus||!/^(?:(?:嗯|那|好|请|你|帮我|给我)[，,\s]*)*(?:把|将)?(?:这件事(?:情)?|这个(?:事(?:情)?)?|这段(?:话)?|这条(?:要求|规则)?|刚才(?:那句话|那条要求)?)(?:给我|帮我)?(?:牢牢|好好)?(?:记住|记下来|保存)(?:了|吧|下来)?[。！!\s]*$/u.test(focus.trim()))return [];
 let index=-1;for(let i=turns.length-1;i>=0;i--)if(turns[i].role==='user'&&turns[i].content===focus){index=i;break;}
 if(index<3)return [];
 const [source,confirmation,explanation]=turns.slice(index-3,index);
 if(source.role!=='assistant'||confirmation.role!=='user'||explanation.role!=='assistant'
  ||! /^(?:是的|对的|对呀|对啊|没错|就是这样|是这样)(?:[，,。；;！!]|$)/u.test(confirmation.content.trim())
  ||!/(?:为什么|为何|怎么|原因|经过)/u.test(confirmation.content)
  ||/(?:另外|换个话题|顺便|此外|另一个话题)/u.test(explanation.content))return [];
 const plain=(s:string)=>s.replace(/[\p{P}\s]/gu,'');
 const sourceText=plain(source.content),explained=plain(explanation.content);
 if(!Array.from({length:Math.max(0,sourceText.length-3)},(_,i)=>sourceText.slice(i,i+4)).some(part=>explained.includes(part)))return [];
 return adoptedCommunicationAnchors(turns.slice(0,index+1)).filter(a=>a.turnId===source.id&&a.adoption===confirmation.content);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须为对象`);
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[], label: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${label}包含未经允许的字段`);
}
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}不能为空`);
  return value;
}
const adopted = isExplicitAdoption;

/** Reject invalid claims; incomplete old-card support may only be downgraded to review. Never mutates stored records. */
export function parseSourceCompilation(raw: string, turns: DreamTurn[], targetIds: string[] = [], focus?: string, targetCards:Array<{id:string;memory:string;kind:string}>=[], nonSexualRoleOnly=false, discardSessionHistory=false, isolateInvalidClaims=false): SourceCompilation {
  const root = object(JSON.parse(raw), '计划');
  keys(root, ['claims','dispositions','questions'], '计划');
  if (!Array.isArray(root.claims) || !Array.isArray(root.dispositions) || !Array.isArray(root.questions)) throw new Error('计划必须包含三个数组');
  if (new Set(targetIds).size !== targetIds.length || targetIds.some(id => typeof id !== 'string' || !id)) throw new Error('目标ID无效或重复');
  if(isolateInvalidClaims){
    if(targetIds.length||targetCards.length)throw Error('目标维护不允许逐项隔离来源失败');
    // Validate the entire envelope before accepting any claim. In extraction
    // mode dispositions must still be empty and questions must retain their schema.
    const envelope=parseSourceCompilation(JSON.stringify({...root,claims:[]}),turns,[],focus,[],nonSexualRoleOnly,discardSessionHistory);
    const claims:SourceClaim[]=[],rejectedClaims:NonNullable<SourceCompilation['rejectedClaims']>=[];
    for(const [index,item] of root.claims.entries()){
      try {
        const parsed=parseSourceCompilation(JSON.stringify({claims:[item],dispositions:[],questions:[]}),turns,[],focus,[],nonSexualRoleOnly,discardSessionHistory);
        claims.push(...parsed.claims);
      } catch(error){
        const rejection:NonNullable<SourceCompilation['rejectedClaims']>[number]={index,reason:error instanceof Error?error.message:String(error)};
        // Diagnostic identity only, never an admitted claim. A later verified
        // repair can resolve this exact candidate without guessing from indexes.
        try {
          const c=object(item,'rejected claim'),semantics=parseMemorySemantics(object(c.semantics,'semantics'));
          if(typeof c.memory==='string'&&c.memory.length<=400&&['fact','preference','interaction'].includes(String(c.kind)))
            rejection.candidate={memory:c.memory,kind:c.kind as SourceClaim['kind'],semantics};
        } catch { /* Unknown identities remain unresolved. */ }
        rejectedClaims.push(rejection);
      }
    }
    return {...envelope,claims,...(rejectedClaims.length?{rejectedClaims}:{})};
  }
  const claims = root.claims.map((item, index):SourceClaim|undefined => {
    const c = object(item, `claim ${index}`);
    keys(c, ['memory','kind','evidence','semantics','contextEvidence'], 'claim');
    let memory = text(c.memory, 'memory');
    // A save request with no concrete object is not the object it asks to save.
    // Apply across categories so relabelling the same shell cannot bypass this.
    if(saveObjectShell(memory))throw new Error('保存指令壳缺少具体内容；须提取已采纳对象及来源，不能换类别重复保存');
    if(nonSexualRoleOnly&&sexualizedRoleMemory(memory))throw new Error('本批涉及未成年设定，旧性化互动只能保留历史，不得生成活动记忆');
    const chinese = memory.match(/[\u3400-\u9fff]/gu)?.length || 0;
    if (memory.length < 4 || memory.length > 400 || chinese < 4 || chinese * 2 < (memory.match(/[A-Za-z]/g)?.length || 0)) throw new Error('记忆必须为4至400字中文');
    if (c.kind !== 'fact' && c.kind !== 'preference' && c.kind !== 'interaction') throw new Error('kind无效');
    const supplied = object(c.semantics, 'semantics');
    const semantics = parseMemorySemantics(supplied);
    if (Object.keys(supplied).some(key => !(key in semantics))) throw new Error('semantics含不允许的状态或字段');
    if (['inferred','conflicted'].includes(String(semantics.evidenceStatus))) throw new Error('未核实命题必须待确认，不能编译为当前事实');
    if (['subject','world','category','priority','lifecycle'].some(key => !semantics[key])) throw new Error('缺少必要语义字段');
    if (!Array.isArray(c.evidence) || !c.evidence.length) throw new Error('缺少用户来源');
    const evidence = c.evidence.map(value => {
      if(typeof value==='string')return text(value,'evidence');
      const ref=object(value,'用户引文');keys(ref,['turnId','role','quote'],'用户引文');
      const quote=text(ref.quote,'用户引文');
      if(ref.role!=='user'||!turns.some(t=>t.id===ref.turnId&&t.role==='user'&&t.content.includes(quote)))throw new Error('用户引文没有对应原始消息');
      return quote;
    });
    const sources = sourcesFor(evidence, turns);
    if (evidence.some(quote => quote.trim().length < 2 || !sources.some(s => s.quote === quote))) throw new Error('引文没有同段用户原话');
    if (focus !== undefined && !evidence.some(quote => focus.includes(quote) && turns.some(t => t.role === 'user' && t.content === focus && t.content.includes(quote)))) throw new Error('缺少当前原话证据');
    let contextEvidence: SourceClaim['contextEvidence'];
    if (c.contextEvidence !== undefined) {
      if (!Array.isArray(c.contextEvidence) || !c.contextEvidence.length) throw new Error('contextEvidence无效');
      const fiction=semantics.world==='fictional'&&['story_character','relationship'].includes(String(semantics.subject))&&semantics.category==='story';
      const guidance=semantics.world==='real'&&semantics.subject==='user'&&semantics.category==='communication_preference'&&c.kind==='preference'&&communicationGuidance(memory);
      if(!fiction&&!guidance)throw new Error('助手上下文只能用于虚构故事或用户明确采纳的沟通表达建议');
      if (!evidence.some(adopted)) throw new Error('助手故事没有用户采纳证据');
      contextEvidence = c.contextEvidence.map(value => {
        const ref = object(value, 'contextEvidence');
        keys(ref, ['turnId','role','quote'], 'contextEvidence');
        const quote = text(ref.quote, 'context quote');
        if(guidance&&!communicationGuidance(quote))throw new Error('采纳的助手上下文必须是沟通表达建议，不能是身份或医疗推测');
        const adoptionProblem=assistantContextAdoptionProblem(ref,evidence,turns);
        if(adoptionProblem)throw new Error(adoptionProblem);
        return {turnId: ref.turnId as number|string, role: 'assistant' as const, quote};
      });
    }
    const kind: SourceClaim['kind'] = c.kind;
    const selectedGuidance=currentAdoptedGuidance(turns,focus);
    if(semantics.category==='communication_preference'&&selectedGuidance.length
      &&!selectedGuidance.some(anchor=>contextEvidence?.some(ref=>ref.turnId===anchor.turnId&&ref.quote===anchor.quote)
        &&evidence.some(q=>anchor.adoption.includes(q)&&isExplicitAdoption(q))))
      throw Error('本次指代保存紧邻用户明确确认的应答；必须引用currentAdoptedGuidance中的助手原句和配对确认，不能把较早已被纠正的措辞当作当前要求');
    const admission=assessMemoryAdmission({memory,evidence,kind,semantics,contextEvidence},turns);
    // New extraction must not let irrelevant session-only history poison an
    // otherwise valid preference batch. Target maintenance remains all-or-review.
    if(discardSessionHistory&&!targetIds.length&&!admission.allow&&['none','session'].includes(admission.retention))return undefined;
    if(discardSessionHistory&&admission.classification==='stable_preference'&&admission.retention==='durable'
      &&(semantics.lifecycle==='session'||semantics.category==='event'))
      throw Error('原话支持稳定个人偏好，不能降为一次事件而漏存；沟通偏好用communication_preference，其他个人偏好用stable_fact，并保留主观观点范围');
    if(admission.classification==='stable_preference'&&/(?:说话|声音|语气).{0,16}(?:一惊一乍|吓人|突然激动)/u.test(evidence.join('\n'))
      &&(kind!=='preference'||semantics.category!=='communication_preference'))
      throw Error('声音表达不适应拆为持续表达偏好，不仅保存成一次抱怨事件；临时音量反馈不能混入同一命题');
    if((discardSessionHistory||currentAdoptedGuidance(turns,[...turns].reverse().find(t=>t.role==='user')?.content).length>0)
      &&contextEvidence&&semantics.category==='communication_preference'
      &&!communicationContentSupported(memory,contextEvidence.map(ref=>ref.quote))){
      const anchors=adoptedCommunicationAnchors(turns);
      if(contextEvidence.every(ref=>anchors.some(anchor=>anchor.turnId===ref.turnId&&anchor.quote===ref.quote))){
        const exact=contextEvidence.map(ref=>ref.quote).join('\n\n');
        if(exact.length<=400)memory=exact; // preserve selected original guidance; never invent a paraphrase
      }
    }
    if(admission.retention==='none'||admission.retention==='session')semantics.lifecycle='session';
    else if(admission.retention==='active'&&semantics.lifecycle==='durable')semantics.lifecycle='active';
    const card = {...parseMemoryCardText(memory), kind};
    const metadata = {...semantics, evidence, contextTurns: turns, contextEvidence};
    // Authored context remains separate from user evidence and must pass paired adoption checks.
    const problem = sourceFidelityProblem(card, metadata);
    if (problem) throw new Error(problem);
    if (contextEvidence) {
      // Story adoption does not prove that a requested real interaction happened.
      if (semantics.commitmentState || semantics.progress) throw new Error('故事背景不能证明现实事件状态');
    } else if (!evidenceGuard(card, metadata)) throw new Error('候选违反来源主体、世界或事件状态约束');
    if(semantics.category==='plan'&&(!semantics.commitmentState||!semantics.progress))throw new Error('计划必须分别提供意向状态与执行进度，不能以默认请求代替用户未来计划');
    return {memory, kind, evidence, semantics, ...(contextEvidence ? {contextEvidence} : {})};
  }).filter((claim):claim is SourceClaim=>claim!==undefined);
  const seen = new Set<string>();
  const dispositions: SourceDisposition[] = root.dispositions.map(value => {
    const d = object(value, 'disposition');
    keys(d, ['id','verdict','claimIndexes','reason','question'], 'disposition');
    const id = text(d.id, 'target ID');
    if (!targetIds.includes(id) || seen.has(id)) throw new Error('目标ID外来或重复');
    seen.add(id);
    if (d.verdict !== 'supported' && d.verdict !== 'replace' && d.verdict !== 'uncertain' && d.verdict !== 'obsolete') throw new Error('verdict无效');
    if (!Array.isArray(d.claimIndexes) || d.claimIndexes.some(i => !Number.isInteger(i) || i < 0 || i >= claims.length) || new Set(d.claimIndexes).size !== d.claimIndexes.length) throw new Error('claimIndexes无效');
    if ((d.verdict === 'replace' || d.verdict === 'supported' && targetCards.find(t=>t.id===id)?.kind!=='rule') && !d.claimIndexes.length) throw new Error('支持或替换必须有完整命题');
    const reason = text(d.reason, 'reason');
    let question = d.question === undefined || d.question === '' ? undefined : text(d.question, 'question');
    if((d.verdict==='uncertain'||d.verdict==='replace')&&!question){
      const target=targetCards.find(t=>t.id===id);const title=target?parseMemoryCardText(target.memory).title:'这条旧记忆';
      const gap=target?sourceFidelityProblem({...parseMemoryCardText(target.memory),kind:target.kind as SourceClaim['kind']},{evidence:(d.claimIndexes as number[]).flatMap(i=>claims[i].evidence)}):undefined;
      // A complete evidence-backed replacement is not itself uncertainty.
      // Keep the fail-closed fallback for actual uncovered fields or uncertain verdicts.
      if(d.verdict==='uncertain'||gap)question=gap?.includes('学历')?'旧记录中的学历还没有原话支持。你目前的学历阶段是什么？':gap?.includes('年龄')?'旧记录中的年龄还没有原话支持。你希望保存的确切年龄或出生日期是什么？':`关于“${title}”，${gap||reason}。请确认或更正其中尚未核实的内容？`;
    }

    return {id, verdict: d.verdict, claimIndexes: d.claimIndexes as number[], reason, ...(question ? {question} : {})};
  });
  for(const d of dispositions){
    const old=targetCards.find(t=>t.id===d.id);
    if(d.verdict==='supported'&&old&&old.kind!=='rule'){
      const support=d.claimIndexes.flatMap(i=>claims[i].evidence);
      const problem=sourceFidelityProblem({...parseMemoryCardText(old.memory),kind:old.kind as SourceClaim['kind']},{evidence:support});
      if(problem){d.verdict='uncertain';d.reason='程序来源校验发现原卡仍含未核实命题：'+problem;d.question=problem.includes('学历')?'旧记录中的学历还没有原话支持。你目前的学历阶段是什么？':`原卡仍需核对：${problem}。请提供确切内容？`;}
    }
  }
  if (seen.size !== targetIds.length) throw new Error('遗漏目标ID');
  const questions = root.questions.map(value => {
    const q = object(value, 'question');
    keys(q, ['reason','question'], 'question');
    return {reason: text(q.reason, 'reason'), question: text(q.question, 'question')};
  });
  // Put all uncertainty into the common persistence surface, including per-card questions.
  for (const d of dispositions) if (['uncertain','replace'].includes(d.verdict) && d.question && !questions.some(q => q.question === d.question)) questions.push({reason: d.reason, question: d.question});
  return {claims, dispositions, questions};
}

/** Maintenance may correct selected propositions, never mine their surrounding conversation. */
export function constrainMaintenanceCompilation(compilation:SourceCompilation, targets:Array<{id:string;lifecycle?:string}>) : SourceCompilation {
 const owned=new Set(compilation.dispositions.flatMap(d=>d.claimIndexes));
 if(compilation.claims.some((_,index)=>!owned.has(index)))throw Error('目标维护不能补抽上下文旁支；请使用有范围的显式来源修复');
 const kept=new Map<number,number>(),claims:SourceClaim[]=[];
 for(const [index,claim] of compilation.claims.entries()){
  if(!claimHasMemoryValue(claim))continue;
  const owners=compilation.dispositions.filter(d=>d.claimIndexes.includes(index)).map(d=>targets.find(t=>t.id===d.id)).filter(Boolean);
  if(claim.semantics.lifecycle==='durable'&&owners.length&&owners.every(t=>t!.lifecycle==='session')&&!claim.evidence.some(adopted))throw Error('旧会话事实没有新保存意图，不能通过维护升级为长期记忆');
  kept.set(index,claims.length);claims.push(claim);
 }
 return {claims,dispositions:compilation.dispositions.map(d=>{
  const indexes=d.claimIndexes.flatMap(i=>kept.has(i)?[kept.get(i)!]:[]);
  return d.claimIndexes.length&&!indexes.length?{id:d.id,verdict:'obsolete',claimIndexes:[],reason:'一次性知识问题或未采纳候选不具有长期记忆价值；原话及旧版本保留'}:{...d,claimIndexes:indexes};
 }),questions:compilation.questions.filter(q=>!compilation.dispositions.some(d=>d.question===q.question&&d.claimIndexes.length&&d.claimIndexes.every(i=>!kept.has(i))))};
}
/** Evidence truth is separate from future value. Explicit save retains the user's actual intent. */
export function claimHasMemoryValue(claim:Pick<SourceClaim,'evidence'|'memory'>):boolean {
 return assessMemoryAdmission(claim).allow;
}
