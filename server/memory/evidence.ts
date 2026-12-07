import { createHash } from 'node:crypto';
import type { MemoryKind, OrganizedMemoryCard } from './types.js';
import type { DreamTurn } from './dream-evidence.js';
import {parseMemoryCardText} from './cards.js';
import { completionSupported, planState, validSources } from './policy.js';
import {communicationContentSupported,communicationGuidance,concreteInlineNamingAssertion,explicitCommunicationDirective,isExplicitAdoption} from './admission.js';
import {institutionSourceProjection} from './proposition.js';

export type MemorySource = { turnId: number | string; sessionId?: string; role: 'user'|'assistant'; quote: string; original: string; sourceVersion: number; at?: string };
export type MemoryRecord = {
 id: string; memory: string; kind: MemoryKind; subject: string;
 world: 'real'|'fictional'|'quoted'|'hypothetical';
 category: 'stable_fact'|'communication_preference'|'current_concern'|'event'|'plan'|'story'|'rule';
 priority: 'P0'|'P1'|'P2'|'P3'; evidenceStatus: 'direct'|'confirmed'|'inferred'|'legacy'|'conflicted';
 lifecycle: 'session'|'active'|'durable'; status: 'candidate'|'current'|'superseded'|'retracted';
 sources: MemorySource[]; version: number; recordedAt: string; validFrom?: string; validTo?: string;
 reviewAfter?: string; eventId?: string; commitmentState?: 'requested'|'confirmed'|'planned'|'completed';
 progress?: 'unknown'|'in_progress'|'completed'|'cancelled'|'rescheduled'|'superseded';
 metadata: Record<string, unknown>;
};
/** Only these typed attributes may come from extraction/review; arbitrary model metadata cannot change storage state. */
export function parseMemorySemantics(value: unknown): Record<string, unknown> {
 if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
 const record=value as Record<string,unknown>, result:Record<string,unknown>={};
 const fields:Record<string,string[]>={
  subject:['user','assistant','other','relationship','story_character'],world:['real','fictional','quoted','hypothetical'],
  category:['stable_fact','communication_preference','current_concern','event','plan','story','rule'],
  priority:['P0','P1','P2','P3'],evidenceStatus:['direct','confirmed','inferred','conflicted'],lifecycle:['session','active','durable'],
  commitmentState:['requested','confirmed','planned','completed'],
  progress:['unknown','in_progress','completed','cancelled','rescheduled','superseded'],
 };
 for(const [field,allowed] of Object.entries(fields)) {
  if(record[field]!==undefined) {
   if(typeof record[field]!=='string'||!allowed.includes(record[field] as string)) throw new Error(`记忆语义字段无效：${field}`);
   result[field]=record[field];
  }
 }
 for(const field of ['validFrom','validTo','reviewAfter']) if(record[field]!==undefined) {
  if(typeof record[field]!=='string'||!Number.isFinite(Date.parse(record[field] as string))) throw new Error(`记忆时间字段无效：${field}`);
  result[field]=record[field];
 }
 if(typeof record.eventId==='string' && record.eventId.length<=160) result.eventId=record.eventId;
 return result;
}
export const LEDGER_KEY = 'sumoer.memory-ledger.v2';
export type MemoryLedger = { schemaVersion: 2; records: Record<string, MemoryRecord>; versions: Record<string, MemoryRecord[]>; migratedIds: string[] };
type LedgerReader = {
  getState(key: string): string | undefined;
  readMemoryLedgerSnapshot?(): {revision: number; value: string | undefined};
};
type LedgerLog = import('../store.js').NewMemoryReconciliationLog;
type LedgerWriter = LedgerReader & {
  setState(key: string, value: string): void;
  setStatesAtomic?(entries: Array<{key: string; value: string}>, logs?: LedgerLog[]): void;
  commitMemoryLedger?(revision: number, value: string, entries?: Array<{key: string; value: string}>, logs?: LedgerLog[]): void;
};
const ledgerReads = new WeakMap<MemoryLedger, {store: LedgerReader; revision: number}>();

export function readLedger(store: LedgerReader): MemoryLedger {
  const snapshot = store.readMemoryLedgerSnapshot?.();
  const raw = snapshot ? snapshot.value : store.getState(LEDGER_KEY);
  const ledger: MemoryLedger = raw ? JSON.parse(raw) : {schemaVersion:2,records:{},versions:{},migratedIds:[]};
  if(ledger.schemaVersion!==2 || !ledger.records || !ledger.versions) throw new Error('记忆权威记录版本无法读取，禁止回退到无证据索引');
  if (snapshot) ledgerReads.set(ledger, {store, revision: snapshot.revision});
  return ledger;
}

export function commitLedger(store: LedgerWriter, ledger: MemoryLedger, entries: Array<{key: string; value: string}> = [], logs: LedgerLog[] = []): void {
  const raw = JSON.stringify(ledger);
  if (store.commitMemoryLedger) {
    const read = ledgerReads.get(ledger);
    if (!read || read.store !== store) throw new Error('缺少权威记忆读取版本');
    store.commitMemoryLedger(read.revision, raw, entries, logs);
    return;
  }
  // Lightweight legacy adapters can supply the original synchronous store contract.
  if (entries.length || logs.length) {
    if (!store.setStatesAtomic) throw new Error('缺少记忆提交事务');
    store.setStatesAtomic([{key: LEDGER_KEY, value: raw}, ...entries], logs);
  } else store.setState(LEDGER_KEY, raw);
}
/** Audit identifiers belong to operation receipts, not the semantic version of a fact. */
export function memorySemanticFingerprint(record:MemoryRecord):string {
 const audit=new Set(['mutationInputSha256','writeIdentity','writeOutputSha256','consolidationPlanId','consolidationCardIndex','consolidationVersion','consolidationStaged','appliedFingerprints','sourceRepairPlan','sourceRepairExpectedHash','sourceRepairClaim','consolidationUndoId','lastReviewedAt','reviewedAt','sourceRepairReason','sourceRepairQuestion','semanticScopeOrigins']);
 const sets=new Set(['sources','contextEvidence','evidence','requiredEvidence']);
 const canonical=(value:unknown,key=''):unknown=>{
  if(Array.isArray(value)){const items=value.map(v=>canonical(v));return sets.has(key)?[...new Map(items.map(v=>[JSON.stringify(v),v])).entries()].sort(([a],[b])=>a.localeCompare(b)).map(([,v])=>v):items;}
  return value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v,k)])):value;
 };
 const {version:_version,recordedAt:_recordedAt,metadata,...fields}=record;
 const semanticMetadata=Object.fromEntries(Object.entries(metadata).filter(([key])=>!audit.has(key)).map(([key,value])=>[
  key,key==='semanticReview'&&value&&typeof value==='object'
   ?Object.fromEntries(Object.entries(value).filter(([field])=>!['reason','at','reviewedAt'].includes(field))):value,
 ]));
 return createHash('sha256').update(JSON.stringify(canonical({...fields,metadata:semanticMetadata}))).digest('hex');
}
export function appendRecord(ledger: MemoryLedger, record: MemoryRecord): void {
 const prior=ledger.records[record.id];
 const stable=memorySemanticFingerprint;
 if(prior && stable(prior)===stable(record)) return;
 const next={...record,version:(prior?.version||0)+1};
 ledger.records[next.id]=next;
 (ledger.versions[next.id] ||= []).push(structuredClone(next));
}
export function sourcesFor(evidence: string[], turns: DreamTurn[], sessionId?: string): MemorySource[] {
 return evidence.flatMap(quote=>turns.filter(t=>t.role==='user' && t.recognition?.status!=='pending' && t.content.includes(quote)).map(t=>({
  turnId:t.id ?? `snapshot:${createHash('sha256').update(JSON.stringify([t.sessionId||sessionId,t.role,t.content,t.createdAt])).digest('hex')}`,
  sessionId:t.sessionId||sessionId,role:t.role,quote,original:t.content,sourceVersion:t.sourceVersion||1,at:t.createdAt,
 })));
}
export function mergeSources(a: MemorySource[], b: MemorySource[]): MemorySource[] {
 return [...new Map([...a,...b].map(s=>[JSON.stringify([s.sessionId,s.turnId,s.role,s.sourceVersion,s.quote,s.original,s.at]),s])).values()];
}
export function deriveRecord(id:string,memory:string,kind:MemoryKind,metadata:Record<string,unknown>,previous?:MemoryRecord): MemoryRecord {
 const now=new Date().toISOString();
 const sources=mergeSources(metadata.replaceSupportSources===true?[]:previous?.sources||[],Array.isArray(metadata.sources)?metadata.sources as MemorySource[]:[]);
 const quotes=sources.map(s=>s.quote).join('\n');
 const world=metadata.world==='fictional'||metadata.world==='quoted'||metadata.world==='hypothetical'?metadata.world:'real';
 const communication=kind==='preference' && /(?:你|回答|说话|聊天|陪|催|故事|称呼|追问|打断)/u.test(quotes);
 const temporary=/(?:今天|最近|这周|明天|这次|正在|目前|考试|担心|困扰)/u.test(quotes);
 const inferredCategory=kind==='rule'?'rule':world==='fictional'?'story':communication?'communication_preference':kind==='interaction'?'plan':temporary?'current_concern':kind==='preference'?'event':'stable_fact';
 const category=(parseMemorySemantics({category:metadata.category}).category || inferredCategory) as MemoryRecord['category'];
 if(category==='communication_preference') kind='preference';
 if(category==='plan') kind='interaction';
 const evidenceStatus=metadata.evidenceStatus==='legacy'?'legacy':metadata.evidenceStatus==='inferred'?'inferred':metadata.evidenceStatus==='conflicted'?'conflicted':metadata.evidenceStatus==='confirmed'?'confirmed':sources.length?'direct':'legacy';
 const lifecycle=(parseMemorySemantics({lifecycle:metadata.lifecycle}).lifecycle || (category==='current_concern'||category==='plan'?'active':'durable')) as MemoryRecord['lifecycle'];
 const explicitPriority=parseMemorySemantics({priority:metadata.priority}).priority as MemoryRecord['priority']|undefined;
 const priority:MemoryRecord['priority']=explicitPriority || previous?.priority || (category==='communication_preference' && kind==='preference' && ['direct','confirmed'].includes(evidenceStatus) && communication?'P0':'P2');
 const latestSourceAt=(items:MemorySource[])=>Math.max(0,...items.map(s=>Date.parse(s.at||'')).filter(Number.isFinite));
 const sourceAt=latestSourceAt(sources);
 const renewed=sourceAt>latestSourceAt(previous?.sources||[]);
 const expires=lifecycle==='active'?new Date((sourceAt>0?sourceAt:Date.now())+(category==='current_concern'?7:30)*86400000).toISOString():undefined;
 const specifiedReview=typeof metadata.reviewAfter==='string'?metadata.reviewAfter:undefined;
 const reviewAfter=renewed && (!specifiedReview || specifiedReview===previous?.reviewAfter)
   ? expires : specifiedReview || previous?.reviewAfter || expires;
 return {id,memory,kind,subject:typeof metadata.subject==='string'?metadata.subject:'user',world,category,priority,evidenceStatus,lifecycle,
  status:metadata.status==='retracted'?'retracted':metadata.status==='historical'||metadata.status==='superseded'?'superseded':metadata.status==='candidate'?'candidate':'current',sources,
  version:previous?.version||0,recordedAt:now,validFrom:typeof metadata.validFrom==='string'?metadata.validFrom:previous?.validFrom||sources[0]?.at,
  validTo:typeof metadata.validTo==='string'?metadata.validTo:previous?.validTo,
  reviewAfter,
  eventId:typeof metadata.eventId==='string'?metadata.eventId:typeof metadata.sessionId==='string'?metadata.sessionId:previous?.eventId,
  ...(kind==='interaction'||category==='plan'?planState(metadata,Array.isArray(metadata.sources)?metadata.sources as MemorySource[]:[],previous):{}),
  metadata:{...previous?.metadata,...metadata,sources},
 };
}
export function recallEligible(metadata: Record<string,unknown>, now=Date.now(), world='real', sessionId?:string): boolean {
 if(['historical','superseded','retracted','candidate'].includes(String(metadata.status))) return false;
 if(metadata.world && metadata.world!==world) return false;
 if(metadata.lifecycle==='session' && (!sessionId || metadata.sessionId!==sessionId)) return false;
 if(['legacy','inferred','conflicted'].includes(String(metadata.evidenceStatus))) return false;
 if(['direct','confirmed'].includes(String(metadata.evidenceStatus)) && !validSources(metadata.sources).length) return false;
 if(typeof metadata.memory==='string'&&sourceFidelityProblem({...parseMemoryCardText(metadata.memory),kind:metadata.kind as MemoryKind || 'fact'},
   {...metadata,evidence:validSources(metadata.sources).map(s=>s.original),requiredEvidence:undefined}))return false;
 if(metadata.category!=='plan' && typeof metadata.validFrom==='string' && Date.parse(metadata.validFrom)>now) return false;
 if(metadata.category!=='plan' && typeof metadata.validTo==='string' && Date.parse(metadata.validTo)<=now) return false;
 if(metadata.category!=='plan' && typeof metadata.reviewAfter==='string' && Date.parse(metadata.reviewAfter)<=now && metadata.lifecycle==='active') return false;
 return true;
}
const numberValue=(text:string):number=>{
 if(/^\d+$/.test(text))return Number(text);
 const digits:Record<string,number>={零:0,〇:0,一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
 if(text.includes('十')){const[a,b]=text.split('十');return (a?digits[a]:1)*10+(b?digits[b]:0);}
 return text.length===1?digits[text]:Number.NaN;
};
/** Resolve only the nearest concrete USER statement adopted in the same local exchange.
 * Returned sources must be retained by writers; assistant clarification never becomes user evidence. */
export function adoptedUserContentSources(memory:string,evidence:string[],turns:DreamTurn[]):MemorySource[] {
 const normalize=(s:string)=>s.replace(/^(?:请)?(?:记住|记下来)[，,：: ]*/u,'').replace(/^(?:用户|用户|我)(?:自己)?/u,'我').replace(/[^\p{L}\p{N}]/gu,'');
 const content=parseMemoryCardText(memory).content;
 const resolved:MemorySource[]=[];
 for(let i=0;i<turns.length;i++){
  const adoption=turns[i];
  if(adoption.role!=='user'||adoption.recognition?.status==='pending'||!isExplicitAdoption(adoption.content)||!evidence.some(q=>adoption.content.includes(q)&&isExplicitAdoption(q)))continue;
  let j=i-1;while(j>=0&&turns[j].role!=='user')j--;
  if(j<0||i-j>4)continue;
  const prior=turns[j],between=turns.slice(j+1,i);
  if(prior.recognition?.status==='pending'||prior.sessionId!==adoption.sessionId||!/(?:我|本人|咱)/u.test(prior.content))continue;
  // Intervening assistant turns may clarify this preference, never introduce a new assertion.
  if(between.some(t=>t.role!=='assistant'||t.content.length>100||!/[？?]|(?:对吗|是吗|是否)/u.test(t.content)||!/(?:偏好|习惯|记住|保存|确认|这个|这段|这样)/u.test(t.content)))continue;
  let candidate=content;
  if(/长期/u.test(candidate)&&!/长期/u.test(prior.content)){
   if(/(?:最近|目前|现在|今天|这次|暂时)/u.test(prior.content)||!between.some(t=>/长期/u.test(t.content)))continue;
   candidate=candidate.replace(/长期/gu,'');
  }
  if(normalize(candidate)!==normalize(prior.content))continue;
  resolved.push(...sourcesFor([prior.content],[prior]));
 }
 return mergeSources([],resolved);
}

/** A context citation names assistant-authored content, not its adoption object.
 * Deictic agreement binds only the immediately preceding turn in that session.
 * Older content needs an exact quoted save instruction; topic-name similarity is
 * deliberately insufficient. Legacy turns without session IDs share a local
 * window only when it contains at most one explicit session; mixed windows fail closed.
 */
export function assistantContextAdoptionProblem(ref:Record<string,unknown>,evidence:string[],turns:DreamTurn[]):string|undefined {
 if((typeof ref.turnId!=='number'&&typeof ref.turnId!=='string')||ref.role!=='assistant'||typeof ref.quote!=='string'||ref.quote.trim().length<2)return '助手上下文引文无效';
 const quote=ref.quote;
 const sessions=new Set(turns.flatMap(t=>t.sessionId?[t.sessionId]:[]));
 const localSession=sessions.size===1?[...sessions][0]:undefined;
 const session=(turn:DreamTurn)=>turn.sessionId||localSession;
 const matches=turns.flatMap((turn,index)=>turn.id===ref.turnId&&turn.role==='assistant'&&turn.content.includes(quote)?[index]:[]);
 if(!matches.length)return '助手上下文引文没有对应原始来源';
 const identities=new Set(matches.map(i=>JSON.stringify([turns[i].sessionId,turns[i].id,turns[i].content,turns[i].sourceVersion,turns[i].createdAt])));
 if(identities.size!==1)return '助手上下文引文定位不唯一，不能猜测采纳对象';
 if(sessions.size>1&&matches.some(i=>!turns[i].sessionId))return '助手上下文来源缺少会话身份，混合会话不能猜测采纳对象';
 if(matches.some(i=>turns[i].playback&&!turns[i].playback!.spokenPrefix.includes(quote)))return '未确认播放的助手上下文不能作为已采纳来源';
 const explicitlyQuoted=(content:string)=>{
  const before=content.match(/^(?:请|帮我|给我)?(?:记住|记下来|记下|保存|保留)[：:\s]*[“「『"]([^”」』"]+)[”」』"][。！!\s]*$/u);
  const after=content.match(/^(?:请)?(?:把|将)[“「『"]([^”」』"]+)[”」』"](?:记住|记下来|记下|保存|保留)[。！!\s]*$/u);
  return (before?.[1]||after?.[1])===quote;
 };
 const rejectedObject=/(?:不喜欢|不接受|不认可|不赞成|不认同|不同意|不采纳|不采用)[^，,。；;！!?？\n]{0,16}(?:这个|这段|这些|这种|那个|那段|那些|那种|建议|方式|表达|设定|[“「『"])|(?:这个|这段|这些|这种|那个|那段|那些|那种|建议|方式|表达|设定)[^，,。；;！!?？\n]{0,8}(?:不喜欢|不接受|不认可|不赞成|不采纳|不采用)|(?:不要|别|不用)[^，,。；;！!?？\n]{0,6}(?:按|照)[^，,。；;！!?？\n]{0,6}(?:这|那|建议|方式)/u;
 for(const i of matches){
  const source=turns[i],sourceAt=Date.parse(source.createdAt||'');
  for(let j=i+1;j<turns.length;j++){
   const adoption=turns[j],adoptionAt=Date.parse(adoption.createdAt||'');
   if(adoption.role!=='user'||session(adoption)!==session(source)||sessions.size>1&&!adoption.sessionId||adoption.recognition?.status==='pending'
    ||!evidence.some(q=>adoption.content.includes(q)&&isExplicitAdoption(q))||!isExplicitAdoption(adoption.content)||rejectedObject.test(adoption.content)
    ||Number.isFinite(sourceAt)&&Number.isFinite(adoptionAt)&&sourceAt>adoptionAt)continue;
   let previous=j-1;while(previous>=0&&(session(turns[previous])!==session(adoption)||!turns[previous].content.trim()))previous--;
   if(previous===i||explicitlyQuoted(adoption.content.trim())){
    // A vague save cannot silently select an altered assistant restatement over
    // the guidance the user just explicitly confirmed in the same exchange.
    // Exact quotation or a new explicit affirmation can select the new wording.
    const affirmative=(s:string)=>/^(?:是的|对的|对呀|对啊|没错|就是这样|是这样)(?:[，,。；;！!]|$)/u.test(s.trim());
    if(communicationGuidance(quote)&&!explicitlyQuoted(adoption.content.trim())&&!affirmative(adoption.content)){
     const prior=turns[i-1],confirmed=turns[i-2];
     const normalize=(s:string)=>s.replace(/[\p{P}\s]/gu,'');
     if(prior?.role==='user'&&confirmed?.role==='assistant'&&session(prior)===session(source)&&session(confirmed)===session(source)
      &&affirmative(prior.content)&&isExplicitAdoption(prior.content)&&communicationGuidance(confirmed.content)
      &&normalize(confirmed.content)!==normalize(source.content))return '助手改述与紧邻用户已明确确认的沟通建议不同；模糊保存不能覆盖该确认，须明确确认新措辞';
    }
    return;
   }
  }
 }
 return '缺少助手内容之后同会话、就近绑定实际对象的有效用户采纳；较早内容须由用户逐字引用保存';
}
/** Conservative checks for meaning that a broad semantic allow must not erase. */
export function sourceFidelityProblem(card:OrganizedMemoryCard,metadata:Record<string,unknown>):string|undefined {
 const quotes=Array.isArray(metadata.evidence)?metadata.evidence.filter((q):q is string=>typeof q==='string'):[];
 const contextTurns=Array.isArray(metadata.contextTurns)?metadata.contextTurns as DreamTurn[]:[];
 const institution=institutionSourceProjection({memory:card.content,metadata:{...metadata,
  sources:sourcesFor(quotes,contextTurns,typeof metadata.sessionId==='string'?metadata.sessionId:undefined)}});
 if(institution)return `候选学校名称增加了原话没有的限定“${institution.unsupportedQualifier}”；原话完整学校名为“${institution.institution}”，须按原话保留，不补写地点或别名`;
 const refs=Array.isArray(metadata.contextEvidence)?metadata.contextEvidence:[];
 // A contextual self-report in the same quote is content, not just an adoption
 // shell. Keep this narrow: the candidate must retain that complete assertion
 // verbatim (apart from the speaker address and punctuation). Other attribution,
 // temporal, semantic, ASR and protected-write checks remain in their own gates.
 const inlinePreferenceAssertion=(q:string)=>{
  if(metadata.subject!=='user'||metadata.world!=='real')return false;
  const normalize=(s:string)=>s.replace(/^(?:用户|用户|我)/u,'').replace(/[\p{P}\s]/gu,'');
  return q.split(/[，,。；;]/u).some(part=>{
   const assertion=part.trim();
   const match=assertion.match(/^我(?:[^，,。！？!?；;]{1,12}(?:时|期间)|通常|一般|平时)(?:更|最)?(?:不?喜欢|偏好|习惯|常用|爱用)(.{1,60})$/u);
   return !!match&&!/^(?:(?:用|使用|选择|采用|保持|按|以)\s*)?(?:这(?:个|些|样|种)?|那(?:个|些|样|种)?|它|如此)/u.test(match[1])
    &&!/[？?]|吗|是否/u.test(assertion)&&normalize(card.content)===normalize(assertion);
  });
 };
 const deicticSave=(q:string)=>(/(?:记住|保存|记下).{0,12}(?:这段|这个|这些|它|那段|这件事)|(?:这段|这个|这些|它|那段|这件事).{0,16}(?:记住|保存|记下)|(?:就按|就照).{0,8}(?:这个|这段|这样|该)/u.test(q)
  && !concreteInlineNamingAssertion(q)
  && !inlinePreferenceAssertion(q)
  && !/(?:我(?:的|是|在|喜欢|不喜欢|打算|计划)|我(?:最近|目前|现在|一直)*(?:很|特别|有点)?(?:担心|害怕|焦虑|生病|失眠|准备)|[：:“「『])/u.test(q))
  ||/^(?:(?:请|帮我|给我|你|对|对的|是的|没错|好的|好|同意|确认|记住|记下来|记下|保存|保留|就这样|吧|啊|哦|了)[，,。！!\s]*)+$/u.test(q.trim());
 const adoptedUserSources=!refs.length&&quotes.length&&quotes.every(deicticSave)?adoptedUserContentSources(card.content,quotes,contextTurns):[];
 if(!refs.length&&quotes.length&&quotes.every(deicticSave)&&!adoptedUserSources.length)return '指代保存要求缺少具体内容来源；必须绑定实际对象，不能仅凭用户采纳壳保存';
 const fiction=metadata.world==='fictional'&&metadata.category==='story'&&['story_character','relationship'].includes(String(metadata.subject));
 const guidance=metadata.world==='real'&&metadata.category==='communication_preference'&&metadata.subject==='user'&&card.kind==='preference'&&communicationGuidance(card.content);
 if(refs.length&&!fiction&&!guidance)return '助手上下文不能证明现实个人事实，只能支持已采纳故事或沟通表达建议';
 const contextProof:string[]=[];
 for(const ref of refs){
  if(!ref||typeof ref!=='object')return '助手上下文引文无效';
  const r=ref as Record<string,unknown>;
  const adoptionProblem=assistantContextAdoptionProblem(r,quotes,contextTurns);
  if(adoptionProblem)return adoptionProblem;
  if(guidance&&!communicationGuidance(String(r.quote)))return '采纳的助手上下文必须是沟通表达建议，不能是身份或医疗推测';
  contextProof.push(String(r.quote));
 }
 if(refs.length&&guidance&&!communicationContentSupported(card.content,[...quotes,...contextProof]))return '沟通建议的具体内容没有对应采纳来源，不能保存无关表达要求';
 const corpus=[...quotes,...contextProof,...adoptedUserSources.map(s=>s.quote)].join('\n');if(!corpus)return;
 const required=(Array.isArray(metadata.requiredEvidence)?metadata.requiredEvidence:quotes).filter((q):q is string=>typeof q==='string').join('\n');
 const text=card.content;
 if(metadata.world==='fictional'&&/(?:改成|改为|设定为).{0,12}[〇零一二两三四五六七八九十\d]+岁/u.test(required)&&!/(?:以后|将来|考虑|想要|打算|如果)/u.test(required)&&/(?:要求|请求|希望).{0,24}(?:改成|改为|设定为)/u.test(text))return '明确角色属性修订应记录修订后的当前设定，不能仅保存修改请求';
 if(metadata.world==='fictional'&&!/(?:故事里|小说里|假如|假设|我的角色)/u.test(corpus)&&/(?:用户|用户)(?:自己)?(?:也会|会|打算|计划|准备).{0,20}(?:练|健身|学习|考试|工作)/u.test(text)&&/我(?:也|自己)?(?:会|要|打算|计划|准备|练)/u.test(corpus))return '用户自述现实计划不能与角色活动合成一个虚构命题，必须分开主体和范围';
 if((metadata.world||'real')==='real'){
  if(/(?:苏墨儿|墨儿|莫儿|沫儿|助手|角色).{0,28}(?:自己学着练|练臀|练腿|练腹|练肩)/u.test(text)&&!/(?:提醒|说明|讲解|告诉|解释)/u.test(text))return '角色身体活动必须保留虚构范围，不能写成现实计划或事实';
  if(metadata.subject==='user'&&/(?:生日|出生|年龄)/u.test(text)&&/(?:她|他|你的|角色|助手|墨儿|莫儿|沫儿).{0,24}(?:生日|出生|年龄)/u.test(corpus)&&!/(?:我的生日|我出生|我生于|我.{0,8}岁)/u.test(corpus))return '生日主体属于他人或角色，不能保存成用户的生日';
  if(/(?:苏墨儿|墨儿|莫儿|沫儿|助手|角色).{0,32}(?:侍寝|睡裙|穿衣|穿.{0,12}(?:裙|衣)|陪练|喂食|进食|吃甜食)/u.test(text))return '角色身体活动必须保留虚构范围，不能写成现实计划或事实';
  if(metadata.subject==='user'&&!/(?:我|本人|咱)/u.test(corpus)&&['stable_fact','current_concern'].includes(String(metadata.category))){
   for(let i=0;i<contextTurns.length;i++){
    const t=contextTurns[i];if(t.role!=='user'||!quotes.some(q=>t.content.includes(q))||!/(?:这样|那样|怎么全|怎么都|听到没)/u.test(t.content))continue;
    const previous=contextTurns.slice(Math.max(0,i-5),i).reverse().find(t=>t.role==='user');
    if(previous&&/(?:你|墨儿|莫儿|沫儿|角色).{0,12}(?:喜欢|吃|生日|年龄|故乡|家乡|身世|来自|身体|穿)/u.test(previous.content)&&!/(?:我|本人|咱)/u.test(previous.content))return '原话指代对象是助手或角色，不能扩大成用户本人的稳定特征';
   }
  }
 }
 if(/(?:多少年前|距今|离现在)/u.test(required)&&/(?:以后|这样讲|每次|先说|介绍)/u.test(required)
   && !/(?:多少年前|距今|离现在)/u.test(text))return '原话要求相对现在的年数，候选丢失了距今的表达要求';
 for(const [degree,aliases]of [['博士',['博士','读博']],['硕士',['硕士']],['研究生',['研究生','读研']]] as const){
  if(new RegExp('(?:读|攻读|在读|是|学历.{0,3})'+degree,'u').test(text)&&!aliases.some(a=>corpus.includes(a)))return '候选增加了用户原话没有提供的学历';
 }
 const ages=(s:string)=>[...s.matchAll(/([〇零一二两三四五六七八九十\d]{1,5})\s*(?:周岁|岁)/gu)].map(m=>numberValue(m[1]));
 if(ages(text).some(n=>!Number.isFinite(n)||!ages(corpus).includes(n)))return '候选年龄没有对应的用户原话证据';
 const clocks=(s:string)=>[...s.matchAll(/([〇零一二两三四五六七八九十\d]{1,2})(?:[:：]([0-5]\d)|点(?:([〇零一二两三四五六七八九十\d]{1,2})分?|(半))?)?/gu)]
  .filter(m=>/[:：点]/u.test(m[0])).map(m=>numberValue(m[1])*60+(m[4]?30:m[2]?Number(m[2]):m[3]?numberValue(m[3]):0));
 const expected=clocks(required),actual=clocks(text);
 if(expected.length&&(actual.length||/(?:每天|每晚|定时|时刻|开始|结束|安排|计划)/u.test(text)||metadata.category==='plan')
   &&(actual.some(n=>!expected.includes(n))||expected.some(n=>!actual.includes(n))))return '候选遗漏或改变了本次用户原话的时刻，不能用旧时刻代替新要求';
 return;
}
/** Conservative syntax guard. Semantic review still checks full original context before mutation. */
export function evidenceGuard(card: OrganizedMemoryCard, metadata:Record<string,unknown>): boolean {
 const turns=Array.isArray(metadata.contextTurns)?metadata.contextTurns as DreamTurn[]:[];
 const evidence=Array.isArray(metadata.evidence)?metadata.evidence.filter((s):s is string=>typeof s==='string'):[];
 if(!turns.length) return true; // old APIs retain legacy status; never project them as confirmed core preferences
 const sources=sourcesFor(evidence,turns,typeof metadata.sessionId==='string'?metadata.sessionId:undefined);
 if(!sources.length || evidence.some(q=>!sources.some(s=>s.quote===q))) return false;
 if(sourceFidelityProblem(card,metadata))return false;
 const q=evidence.join('\n'), content=card.content;
 if((metadata.commitmentState==='completed' || metadata.progress==='completed') && !completionSupported(q,metadata)) return false;
 if(metadata.commitmentState==='confirmed' && (!/(?:约定|约好|答应|承诺|说定)/u.test(q) || /(?:请|希望|想让|能不能|可以).{0,8}(?:约定|约好|答应|承诺)/u.test(q))) return false;
 // Paired adoption has already checked exact wording, playback, speaker scope,
 // and the user's confirmation above. Syntax in a following "why did it take
 // so long" question is not a prerequisite in the selected response rule.
 if(metadata.subject==='user'&&metadata.world==='real'&&metadata.category==='communication_preference'
  &&card.kind==='preference'&&communicationGuidance(content)
  &&Array.isArray(metadata.contextEvidence)&&metadata.contextEvidence.length>0)return true;
 if(metadata.subject==='user' && /(?:你的|你是|你出生|你喜欢|你不喜欢|你希望)/u.test(q) && !/(?:我的|我是|我出生|我喜欢|我不喜欢|我希望)/u.test(q) && /用户/u.test(content)) return false;
 if(metadata.subject==='assistant' && /用户(?:的|是|出生|喜欢|不喜欢|希望)/u.test(content) && !/(?:我(?:的|是|喜欢|不喜欢|希望)|用户)/u.test(q)) return false;
 if(/^(?:把|请)?(?:这个|这件事|它|那件事)[，, ]*(?:记住|记下来)[。！!]*$/u.test(q)
   || /^(?:这次|这个|它)(?:很|特别)?珍贵[，, ]*(?:记住它)?[。！!]*$/u.test(q)) return false;
 if(evidence.every(s=>/(?:[？?]|[吗呢][。！!]?)$/u.test(s.trim()))
   && !/(?:以后|今后|每次|每回|一直|长期|我喜欢|我希望)/u.test(q)
   && !(metadata.subject==='user'&&metadata.world==='real'&&metadata.category==='communication_preference'&&evidence.some(explicitCommunicationDirective))
   && (card.kind==='preference'||metadata.category==='communication_preference'||/(?:喜欢|兴趣|长期|习惯)/u.test(content))) return false;
 if(/(?:今天|这次|最近).{0,16}(?:焦虑|烦躁|难过|紧张)/u.test(q) && /(?:性格|一直|总是|人格)/u.test(content)) return false;
 const relation='(?:关心|信任|照顾|欺负|误会|讨厌|喜欢|帮助|想念)';
 const modifiers='(?:不|没|没有|很|非常|一直|并不)*';
 if(new RegExp('你'+modifiers+relation+'我','u').test(q)
   &&new RegExp('用户'+modifiers+relation+'(?:助手|苏墨儿)','u').test(content)
   &&!new RegExp('我'+modifiers+relation+'你','u').test(q))return false;
 for (const negative of q.matchAll(/(?:不再|没有|从未|并不|不)(研究|学习|从事|住在|工作于|打算|计划|参加)([^。！？!?，,]{2,24})/gu)) {
  if (content.includes(negative[1]+negative[2]) && !content.includes(negative[0])) return false;
 }
 if(metadata.progress==='cancelled' && !/(?:取消|撤销|不去了|不再做|作废)/u.test(q)) return false;
 if(metadata.progress==='rescheduled' && !/(?:改到|改为|改期|推迟到|延后到|提前到)/u.test(q)) return false;
 const world=metadata.world||'real';
 if(/(?:假如|假设|如果我|要是我)/u.test(q) && world!=='hypothetical') return false;
 if(/(?:故事里|小说里|角色扮演|虚构)/u.test(q) && world!=='fictional') return false;
 if(/(?:朋友说|他(?:说|喜欢)|她(?:说|喜欢)|转述|引用)/u.test(q) && world==='real' && metadata.subject!=='other') return false;
 if(/(?:不喜欢|讨厌|不要|不想)/u.test(q) && /喜欢/u.test(content) && !/(?:不喜欢|讨厌|不要|不想)/u.test(content)) return false;
 const explicitCondition=/(?:只有|除非|当.{1,12}时)/u.test(q);
 // 刚才/方才 name a past moment; 才六点/才三岁 limit a quantity.
 // Neither asserts a prerequisite. Keep genuine 才-action constraints intact.
 const prerequisiteText=q.replace(/(?:刚才|方才)|才(?=\s*[〇零一二两三四五六七八九十百\d]{1,8}\s*(?:点|岁|分钟|小时|天|年))/gu,'');
 const preservedEndpoint=/(?:到|等)[^。！？!?]{0,20}才/u.test(q)&&/(?:直到|之前|为止)/u.test(content);
 if((explicitCondition||/才/u.test(prerequisiteText)&&!preservedEndpoint) && !/(?:只有|除非|当|时|才|条件)/u.test(content)) return false;
 if(/(?:还没有|还没|未曾|没听|未听)/u.test(q) && /(?:已经|已听|已完成)/u.test(content)) return false;
 return true;
}
export function dreamSegments(turns:DreamTurn[], size=24, overlap=4): Array<{start:number;end:number;turns:DreamTurn[]}> {
 const out=[];
 for(let start=0;start<turns.length;start+=size) out.push({start,end:Math.min(turns.length,start+size),turns:turns.slice(Math.max(0,start-overlap),start+size)});
 return out;
}
