import { recallEligible, sourceFidelityProblem, type MemoryRecord, type MemorySource } from "./evidence.js";
import { parseMemoryCardText, serializeMemoryCardText } from "./cards.js";
import { resolveMemoryKind } from "./rules.js";
import { allowedMemoryUse, memoryRelevance, priorityTextBudget, priorityWeight, validSources, sexualizedRoleMemory } from "./policy.js";
import type { MemoryKind } from "./types.js";
import { sameMemoryProposition, compareMemoryPropositions } from './proposition.js';
import { isAssistantProfileQuestion, isUserProfileQuestion, hometownQuery, hometownProfileMatch } from '../../shared/memory-query-intent.js';

export type MemoryQuerySource = {
  id?: string; kind: Exclude<MemoryKind, "rule">; memory: string; source: string;
  sessionId?: string; evidence: string[]; turnSources?: Array<MemorySource & { originalOmitted?: boolean; quoteOmitted?: boolean }>;
  sourcesTruncated?: boolean; sourceCount?: number; sourceLookup?: string; evidenceOmitted?: number;
  subject?: string; world?: string; version?: number; evidenceStatus?: string;
  category?: string; priority?: string; lifecycle?: string; status?: string;
  recordedAt?: string; validFrom?: string; validTo?: string; reviewAfter?: string;
  eventId?: string; commitmentState?: string; progress?: string; allowedUse: string;
  reviewReason?: string; evidenceReview?: unknown;
  historical?: boolean;
};
type QueryData = { facts: string[]; preferences: string[]; interactions: string[]; sources: MemoryQuerySource[]; review: MemoryQuerySource[] };
export type MemoryQueryResult = QueryData & { exactPreference?: {query:string;id:string}; status: "ok" | "empty" | "unavailable" | "error"; data: QueryData; error?: string };
type SearchItem = { id?: string; memory: string; metadata?: Record<string, unknown>; score?: number; semanticScore?: number };
type SearchBackend = { search(query: string, options: { topK: number; filters: Record<string, string> }): Promise<{ results?: SearchItem[] }> };

/** A question may compare user reality with role fiction; do not force both into one world. */
export function memoryQueryWorlds(query:string):string[]{
  if(isAssistantProfileQuestion(query)) return isUserProfileQuestion(query)?['real','fictional']:['fictional'];
  const fictional=/(?:故事里|故事中|剧情|虚构|角色设定|你(?:今年|现在|目前|是)?(?:多大|几岁|多少岁)|(?:你的?|语音陪伴助手的?|助手的?|助手的?|角色)(?:(?!我(?:的|自己|本人|在|是|出生|生日|家乡|故乡|年龄))[^。！？!?]){0,24}(?:年龄|身世|故乡|家乡|老家|出生|生日|背景)|故事.{0,12}(?:讲到哪|进度|结局|续讲|继续|接着)|(?:继续|接着|续讲).{0,16}(?:故事|剧情))/u.test(query);
  if(fictional)return /(?:我自己|我的现实|我的计划|我的经历|我的学校|区分|分别|对比)/u.test(query)?['real','fictional']:['fictional'];
  return [/(?:假设|假如|要是)/u.test(query.replace(/(?:假设|假如|要是)我(?:忘了|忘记了|不记得了)[，,]?/gu,''))?'hypothetical':/(?:转述|引用|朋友说)/u.test(query)?'quoted':'real'];
}

export function mergeMemoryQueryResults(parts:MemoryQueryResult[],topK:number):MemoryQueryResult{
  const take=(field:'sources'|'review',limit:number)=>{const out:MemoryQuerySource[]=[];const seen=new Set<string>();for(let i=0;out.length<limit&&parts.some(p=>p[field].length>i);i++)for(const p of parts){const s=p[field][i];if(!s||out.length>=limit)continue;const key=s.id||JSON.stringify([s.world,s.subject,s.memory]);if(!seen.has(key)){seen.add(key);out.push(s);}}return out;};
  const data:QueryData={facts:[],preferences:[],interactions:[],sources:take('sources',topK),review:take('review',Math.min(topK,4))};
  for(const s of data.sources){const bucket=s.category==='communication_preference'?data.preferences:s.category==='plan'?data.interactions:s.kind==='preference'?data.preferences:s.kind==='interaction'?data.interactions:data.facts;bucket.push(s.memory);}
  const errors=parts.filter(p=>p.error).map(p=>p.error).join('；');return {status:data.sources.length||data.review.length?'ok':parts.some(p=>p.status==='error')?'error':'empty',...data,data,...(errors?{error:errors}:{})};
}

export async function queryMemories(
  backend: SearchBackend | undefined, query: string, topK = 8, signal?: AbortSignal,
  authority?: Record<string, MemoryRecord>, scope: {world?: string; sessionId?: string; now?: number;nonSexualRoleOnly?:boolean} = {},
): Promise<MemoryQueryResult> {
  const data: QueryData = { facts: [], preferences: [], interactions: [], sources: [], review: [] };
  const finish = (status: MemoryQueryResult["status"], error?: string): MemoryQueryResult => ({ status, ...data, data, ...(error ? { error } : {}) });
  if (signal?.aborted) return finish("error", "记忆查询已取消");
  if (!backend && !authority) return finish("unavailable", "Mem0 尚未配置");
  if (!query.trim() || !Number.isInteger(topK) || topK < 1 || topK > 50) return finish("error", "查询不能为空，topK 需要是 1 到 50 的整数");
  let abort: (() => void) | undefined;
  let indexError: string | undefined;
  try {
    const roleProfile=isAssistantProfileQuestion(query)&&scope.world==='fictional';
    const userHome=isUserProfileQuestion(query)&&hometownQuery(query)&&(scope.world||'real')==='real';
    const profileSubjectMatches=(m:Record<string,unknown>)=>roleProfile
      ? m.subject==='assistant' || m.subject==='story_character' && /(?:语音陪伴助手|助手|(?:^|[\n。])角色(?:的|当前|年龄|生日|身世|家乡|故乡|出身))/u.test(String(m.memory||''))
      : !userHome || m.subject==='user';
    const relevance=(memory:string,m:Record<string,unknown>={})=>Math.max(memoryRelevance(query,memory),
      profileSubjectMatches({...m,memory})&&hometownProfileMatch(query,parseMemoryCardText(memory).content,String(m.world||scope.world||'real')) ? .6 : 0);
    const options = { topK: Math.max(topK * 3, 24), filters: { user_id: "severin", agent_id: "sumoer" } };
    const work = backend ? Promise.all([
      backend.search(query, options), backend.search(`用户的沟通、相处、兴趣与回答偏好：${query}`, options),
      backend.search(`用户与语音陪伴助手的约定、承诺、共同计划和未来安排：${query}`, options),
    ]).catch(error => { if (!authority || !Object.keys(authority).length) throw error; indexError = error instanceof Error ? error.message : String(error); return []; }) : Promise.resolve([]);
    const results = signal ? await Promise.race([work, new Promise<never>((_, reject) => {
      abort = () => reject(new Error("记忆查询已取消")); signal.addEventListener("abort", abort, {once:true}); if (signal.aborted) abort();
    })]) : await work;
    // Expanded queries use a different similarity baseline. Keep their recall
    // candidates, but do not compare their raw scores directly to the user's query.
    const pooled: SearchItem[] = results.flatMap((result,index) => (result.results || []).map(item=>({...item,semanticScore:Number(item.score||0),score:Number(item.score||0)*(index===0?1:.45)})));
    if (authority) for (const record of Object.values(authority)) if (relevance(record.memory,{...record.metadata,...record}) > 0) pooled.push({id:record.id,memory:record.memory,metadata:record.metadata,score:0});
    const best = new Map<string, SearchItem>();
    for (const raw of pooled) {
      if(raw.metadata?.consolidationStaged&&(!raw.id||!authority?.[raw.id]))continue;
      const canonical = raw.id ? authority?.[raw.id] : undefined;
      const item = canonical ? {...raw,memory:canonical.memory,metadata:{...canonical.metadata,...canonical}} : authority !== undefined
        ? {...raw,metadata:{...raw.metadata,evidenceStatus:'legacy',status:raw.metadata?.status || 'candidate',category:raw.metadata?.category || (raw.metadata?.kind === 'interaction' ? 'plan' : raw.metadata?.kind === 'preference' ? 'event' : 'stable_fact'),priority:raw.metadata?.priority || 'P3',lifecycle:raw.metadata?.lifecycle || 'durable'}} : raw;
      // Anonymous transport results may have identical text in different scopes
      // or reliability states. Do not collapse those before eligibility checks.
      const key = item.id || JSON.stringify([item.memory,item.metadata || {}]);
      const previous = best.get(key);
      const semanticScore = Math.max(Number(item.semanticScore ?? item.score ?? 0), Number(previous?.semanticScore ?? previous?.score ?? 0));
      best.set(key, {...(!previous || Number(item.score || 0) > Number(previous.score || 0) ? item : previous), semanticScore});
    }
    // Explicit retrospective questions may use a verified past session as history,
    // without reviving its temporary state or requested action for the current chat.
    const retrospective=/(?:还记得|以前|曾经|当时|上次|那次|之前|过去|历史记录|回顾)/u.test(query);
    const historicalSession=(item:SearchItem):boolean=>{
      const m=item.metadata||{},sources=validSources(m.sources),at=Date.parse(String(m.validFrom||sources[0]?.at||''));
      if(!retrospective||m.lifecycle!=='session'||m.status!=='current'||!['direct','confirmed'].includes(String(m.evidenceStatus))
        ||!['event','plan','current_concern'].includes(String(m.category))||!sources.length||!Number.isFinite(at)||at>(scope.now??Date.now()))return false;
      const card=parseMemoryCardText(item.memory);
      return !sourceFidelityProblem({...card,kind:resolveMemoryKind(card,m.kind)},{...m,evidence:sources.map(s=>s.original),requiredEvidence:undefined});
    };
    const ranked = [...best.values()].filter(item => {
      const m = item.metadata || {};
      if(!profileSubjectMatches({...m,memory:item.memory})) return false;
      if(scope.nonSexualRoleOnly&&(sexualizedRoleMemory(item.memory)||validSources(m.sources).some(s=>sexualizedRoleMemory('角色：'+s.original))))return false;
      if (['retracted','superseded','historical'].includes(String(m.status)) || m.world && m.world !== (scope.world || 'real')) return false;
      if (m.lifecycle === 'session' && (!scope.sessionId || m.sessionId !== scope.sessionId) && !historicalSession(item)) return false;
      // Legacy pre-ledger vector callers retain their transport contract; authoritative items require real relevance.
      return !item.id || !authority?.[item.id] || relevance(item.memory,m) > 0 || Number(item.semanticScore ?? item.score ?? 0) >= .55;
    }).sort((a,b) => {
      // Expanded preference/plan queries have different similarity baselines.
      // Their raw score and P0 bonus must not bury a factual match of the original query.
      const originalMatch=(item:SearchItem)=>Boolean(item.id&&authority?.[item.id]&&relevance(item.memory,item.metadata)>0);
      const queryTier=Number(originalMatch(b))-Number(originalMatch(a));
      if(queryTier)return queryTier;
      const rank = (item:SearchItem) => Number(item.score || 0) + relevance(item.memory,item.metadata) * .3 + (priorityWeight[item.metadata?.priority as MemoryRecord['priority']] || 0);
      return rank(b)-rank(a) || String(b.metadata?.recordedAt || '').localeCompare(String(a.metadata?.recordedAt || ''));
    });
    const eligibleItem = (item:SearchItem) => recallEligible(item.metadata || {},scope.now,scope.world || 'real',scope.sessionId)||historicalSession(item);
    // Reliability is decided before deduplication. A candidate cannot take the
    // proposition slot of a verified fact, even when the vector ranks it first.
    const reliable = ranked.filter(eligibleItem);
    // A source-proven atomic school fact covers the recall core of an old card
    // with an unsupported name prefix. Keep the original record and provenance;
    // never let duplicate suppression certify or merge that extra assertion.
    const unsupportedDuplicate=(item:SearchItem)=>reliable.some(other=>other!==item
      &&compareMemoryPropositions(item,other).unsupportedSide==='left');

    const seen: Array<{item:SearchItem;eligible:boolean}> = [];
    const comparable = (item:SearchItem) => ({...item,metadata:{...item.metadata,historical:historicalSession(item)}});
    let budget = 8000, reviewBudget = 2400, sourceBudget = 6000;
    for (const item of ranked) {
      if(unsupportedDuplicate(item))continue;
      const m = item.metadata || {}, card = parseMemoryCardText(item.memory);
      const kind = resolveMemoryKind(card,m.kind);
      if (kind === 'rule' || m.category === 'rule') continue;
      const historical=historicalSession(item);
      const eligible = eligibleItem(item);
      if (!eligible && reliable.some(other=>sameMemoryProposition(comparable(item),comparable(other)))) continue;
      if (seen.some(previous=>previous.eligible===eligible
        && (eligible || previous.item.metadata?.status===m.status && previous.item.metadata?.evidenceStatus===m.evidenceStatus)
        && sameMemoryProposition(comparable(item),comparable(previous.item)))) continue;
      if (eligible ? data.sources.length >= topK : data.review.length >= Math.min(topK,4)) continue;
      seen.push({item,eligible});
      const fidelity=typeof m.memory==='string'?sourceFidelityProblem({...card,kind},{...m,evidence:validSources(m.sources).map(s=>s.original),requiredEvidence:undefined}):undefined;
      const repairQuestion=typeof m.sourceRepairQuestion==='string'?m.sourceRepairQuestion:undefined;
      // Stored repair questions remain available in explicit review interfaces;
      // recall only describes uncertainty and never schedules user questioning.
      const reviewReason = repairQuestion?'来源待核对':m.status === 'candidate' ? '候选尚未核实' : ['inferred','legacy','conflicted'].includes(String(m.evidenceStatus)) ? `证据状态：${m.evidenceStatus}` : fidelity || '时效、原话或有效性待核对';
      const tag = m.world && m.world !== 'real' || m.subject && m.subject !== 'user' ? `【主体：${String(m.subject || 'user')}；范围：${String(m.world || 'real')}】` : '';
      const progressNames:Record<string,string> = {unknown:'未知',in_progress:'进行中',completed:'已完成',cancelled:'已取消',rescheduled:'已改期',superseded:'被替代'};
      const planTag = m.category === 'plan' ? `【意向：${String(m.commitmentState || 'requested')}；执行进度：${progressNames[String(m.progress || 'unknown')] || '未知'}；日期不是完成证据】` : '';
      const limit = eligible ? Math.min(budget,priorityTextBudget[m.priority as MemoryRecord['priority']] || 1200) : Math.min(reviewBudget,1200);
      if (limit < 80) continue;
      const historicalTag=historical?`【历史回顾：${String(m.validFrom||validSources(m.sources)[0]?.at)}；不代表当前状态、长期偏好或已执行】`:'';
      const rawMemory = `${eligible ? '' : `【待核对，不能当确定事实：${reviewReason}】`}${historicalTag}${tag}${planTag}${historicalTag || tag || planTag || !eligible ? '\n' : ''}${serializeMemoryCardText(card)}`;
      const memory = rawMemory.length > limit ? rawMemory.slice(0,limit-12)+'…【正文已截短】' : rawMemory;
      if (eligible) budget -= memory.length; else reviewBudget -= memory.length;
      const sources = validSources(m.sources);
      const turnSources: NonNullable<MemoryQuerySource['turnSources']> = [];
      let sourcesTruncated = false;
      for (const original of sources) {
        if (turnSources.length >= 3 || sourceBudget < 160) { sourcesTruncated = true; break; }
        const quote = original.quote.length <= 320 && original.quote.length < sourceBudget - 160 ? original.quote : '';
        const full = original.original.length <= 600 && original.original.length + quote.length < sourceBudget - 160 ? original.original : '';
        const trace = {turnId:original.turnId,sessionId:original.sessionId,role:original.role,sourceVersion:original.sourceVersion,at:original.at,quote,original:full,...(!quote ? {quoteOmitted:true} : {}),...(!full ? {originalOmitted:true} : {})};
        const size = JSON.stringify(trace).length;
        if (size > sourceBudget) { sourcesTruncated = true; break; }
        sourceBudget -= size;
        if (!quote || !full) sourcesTruncated = true;
        turnSources.push(trace);
      }
      const rawEvidence = [...new Set([...sources.map(s => s.quote),...(Array.isArray(m.evidence) ? m.evidence.filter((v):v is string => typeof v === 'string') : [])])];
      const evidence:string[] = [];
      for (const quote of rawEvidence) {
        if (evidence.length >= 3 || quote.length > 320 || quote.length > sourceBudget) { sourcesTruncated = true; continue; }
        evidence.push(quote); sourceBudget -= quote.length;
      }
      const source:MemoryQuerySource = {
        id:item.id,kind,memory,source:typeof m.source === 'string' ? m.source : 'conversation',evidence,
        ...(Array.isArray(m.sources) ? {turnSources} : {}), allowedUse:historical?'仅限历史回顾；不得用作当前状态、长期偏好或已执行证据':eligible ? allowedMemoryUse(m.category) : 'review_only',
        ...(historical?{historical:true}:{}),
        ...(sourcesTruncated ? {sourcesTruncated:true,sourceCount:sources.length,evidenceOmitted:rawEvidence.length-evidence.length,sourceLookup:'完整原话及版本保留在记忆详情和原会话；省略处不能当作完整引文，也不能据此推断否定或完成状态'} : {}),
      };
      for (const field of ['sessionId','subject','world','category','priority','evidenceStatus','lifecycle','status','recordedAt','validFrom','validTo','reviewAfter','eventId','commitmentState','progress'] as const) if (typeof m[field] === 'string') source[field] = m[field] as string;
      if (typeof m.version === 'number') source.version = m.version;
      if (!eligible) {
        source.reviewReason = reviewReason;
        if (m.evidenceReview && typeof m.evidenceReview === 'object') {
          const r=m.evidenceReview as Record<string,unknown>;
          // Free-form audit reasons can contain the same old clarification task.
          // Keep the full text in storage/details, not in conversational recall.
          source.evidenceReview={attempts:r.attempts,at:r.at,watermark:r.watermark,outcome:r.outcome,
            ...(typeof r.reason==='string'?{reason:'复核原因保留于记忆详情'}:{})};
        }
        data.review.push(source); continue;
      }
      const bucket = m.category === 'communication_preference' ? data.preferences : m.category === 'plan' ? data.interactions : kind === 'preference' ? data.preferences : kind === 'interaction' ? data.interactions : data.facts;
      bucket.push(memory); data.sources.push(source);
    }
    return finish(data.sources.length || data.review.length ? 'ok' : 'empty',indexError ? `向量检索不可用，已使用持久记录：${indexError}` : undefined);
  } catch (error) { return finish('error',error instanceof Error ? error.message : String(error)); }
  finally { if (abort) signal?.removeEventListener('abort',abort); }
}
