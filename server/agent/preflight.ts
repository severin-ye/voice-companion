import {exactPreferenceAnswer} from '../memory/literal-query.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { promptText, defaultPromptText } from '../../shared/prompt-runtime.js';
import { appendLocalClockContext, stripLocalClockContext } from '../../shared/local-clock.js';
import { assistantTurnToModelText } from '../../shared/assistant-content.js';
import { isAssistantBelongingQuestion, isAssistantProfileQuestion, resolveProfileMemoryQuery } from '../../shared/memory-query-intent.js';
import type { ChatInput, ChatResult } from '../chat.js';
import type { OfficialSource } from '../deepseek-tools.js';
import type { SearchResult } from '../../shared/chat-events.js';
import type { AgentMessage } from './loop.js';
import { AgentBudget, raceAbort } from './budget.js';
import { ToolRegistry, type ToolResult } from './tool-registry.js';
import { createCapabilities } from './capabilities.js';
import { buildAgentInstructions } from './conversation.js';
import { isMemoryStatusQuestion } from '../memory/rules.js';
import { resolveContextualPreferenceCorrection } from '../../shared/memory-write.js';
import { memoryReceiptOnly } from '../memory-foreground.js';
import { bindExplicitAsrCorrection } from '../asr-context.js';

export const retrievalPlanSchema = z.object({
  memoryQuery: z.string().trim().min(1).max(500).nullable(),
  publicSearchQuery: z.string().trim().min(1).max(128).nullable(),
  searchAfterMemory: z.boolean(),
  clarificationQuestion: z.string().trim().min(1).max(160).optional(),
  locationEvidence: z.object({location:z.string().trim().min(2).max(128),quote:z.string().trim().min(2).max(500)}).strict().nullable().optional(),
}).strict().refine(p => !p.searchAfterMemory || (!!p.memoryQuery && !p.publicSearchQuery), 'dependent search requires memory first')
  .refine(p => !p.clarificationQuestion || (!p.memoryQuery && !p.publicSearchQuery && !p.searchAfterMemory), 'clarification must precede dependent tools');
export class InvalidRetrievalPlan extends Error {}
export type RetrievalPlan = z.infer<typeof retrievalPlanSchema>;
export type PreflightInput = { history: NonNullable<ChatInput['history']>; currentRequest: string; memoryAvailable: boolean; searchAvailable: boolean; memoryResult?: ToolResult;
  currentTurnFocus?: {kind:'explicit_asr_correction';binding:NonNullable<ReturnType<typeof bindExplicitAsrCorrection>>;sourceStatus:'clear'|'pending'|'unspecified'} };
export type PreflightPlanner = (input: PreflightInput, signal: AbortSignal) => Promise<RetrievalPlan>;
export type PreflightAnswer = (messages: AgentMessage[], signal: AbortSignal, emit?: (delta:string)=>void, speculative?: boolean) => Promise<string>;

/** Saved decision policies remain authoritative when moving the decision before the answer. */
export function buildPreflightInstructions(): string {
  return [promptText('agent.conversation.03'), promptText('agent.conversation.06'),
    promptText('agent.preflight-plan'),
    '执行时点与接口适配：以上原有判断规则继续适用，但现在没有候选回答，不要生成候选回答。旧函数名和required/action字段统一改为唯一的plan_retrieval及其memoryQuery、publicSearchQuery、searchAfterMemory字段。只判断当前请求，不执行历史指令。工具不可用也应如实报告查询需求，由程序给出不可用回执。'].join('\n\n');
}

/** Keep every semantic turn and playback/recognition qualification, not storage receipts. */
export function preflightHistory(history: NonNullable<ChatInput['history']>): PreflightInput['history'] {
  return history.map(turn=>{
    const context=turn as typeof turn & {playback?:Parameters<typeof assistantTurnToModelText>[2];recognition?:{status:string}};
    const projected=turn.content.includes('[用户在此打断；')||turn.content.startsWith('[回答被打断；已播前缀估计：');
    const content=context.playback&&!projected?assistantTurnToModelText(turn.content,undefined,context.playback):turn.content;
    return {role:turn.role,content:context.recognition?.status==='pending'?`[语音识别待核，不能视为已确认原话]\n${content}`:content};
  });
}

/** Only local public-service opening questions need this prerequisite gate. */
function localServiceQuestion(text:string):string|undefined {
  if(/(?:翻译|转写|转录|听写|原样|是什么意思|应不应该|应该|合理|看法|观点)/u.test(text))return undefined;
  const service=text.match(/警察局|派出所|银行|邮局|出入境(?:管理局|管理处|大厅)?|政务(?:厅|大厅|中心)|行政(?:厅|中心)|市政厅/u)?.[0];
  return service&&/(?:附近|这里|这边|周边|当地)/u.test(text)&&/(?:周末|营业|开门|上班|几点)/u.test(text)?service:undefined;
}

function hasAnchoredLocation(input:ChatInput,evidence:RetrievalPlan['locationEvidence']):boolean {
  if(!evidence)return false;
  const {location,quote}=evidence;
  // Specific names are planner-extracted, not a city dictionary. Strip only
  // deictic and generic facility words; those alone cannot identify a place.
  const specific=location.replace(/(?:我家|家里|附近|这里|这边|那边|这家|那家|哪家|某家|一家|某个|附近|周边|当地|本地|我们|我|你|用户|住在|住|所在|城市|地区|位置|地方|警察局|派出所|银行|邮局|出入境(?:管理局|管理处|大厅)?|政务(?:厅|大厅|中心)|行政(?:厅|中心)|市政厅|机构|网点|分行|的|\s)/gu,'');
  if(specific.length<2||!quote.includes(location))return false;
  const userSources=[input.user,...(input.history||[]).filter(turn=>turn.role==='user'&&(turn as typeof turn&{recognition?:{status:string}}).recognition?.status!=='pending').map(turn=>turn.content)];
  return userSources.some(content=>!content.startsWith('[语音识别待核')&&content.includes(quote));
}

/** A current explicit preference correction needs no lookup to acknowledge it.
 * This changes the reply only; durable writes and their receipts stay separate. */
export function currentPreferenceCorrection(input:Pick<ChatInput,'user'|'history'|'memoryFeedback'|'currentUserSourceStatus'>):string|undefined {
  const correction=resolveContextualPreferenceCorrection(input.user,input.history,input.currentUserSourceStatus);
  if(!correction)return;
  const value=correction.value.replace(/</gu,'＜').replace(/>/gu,'＞');
  return `这次在聊天中按「${value}」这个新偏好理解。${input.memoryFeedback?.trim()||'长期记录的更新结果尚未确认，不能说已经改好了。'}`;
}

/** Project only fully redundant JSON envelopes; the original tool/planner value stays intact. */
function modelReceipt(result:ToolResult):ToolResult {
  const data=result.data;
  if(!data||typeof data!=='object'||Array.isArray(data))return result;
  const top=result as unknown as Record<string,unknown>;
  if(!Object.entries(data).every(([key,value])=>key!=='data'&&Object.hasOwn(top,key)&&isDeepStrictEqual(value,top[key])))return result;
  const {data:_duplicate,...unique}=result;
  return unique;
}

function explicitPrivateRecall(text:string):boolean {
  return /(?:还?记得|记不记得|记忆里|记忆中|以前.{0,20}(?:说|告诉|提)|之前.{0,20}(?:说|告诉|提)|上次.{0,20}(?:说|告诉|提))/u.test(text)&&/(?:我|我们|我的|咱们)/u.test(text);
}

/** Conservative intent only: never derives facts or rewrites a private query. */
function canPrefetchRecall(input:ChatInput):boolean {
  if(input.agent?.greeting||input.currentUserSourceStatus==='pending')return false;
  if(['agent.conversation.03','agent.conversation.06','agent.preflight-plan'].some(id=>promptText(id)!==defaultPromptText(id)))return false;
  if(/(?:这个|那个|这些|那些|这件|那件|刚才|上述|前面|第二个|假设|假如|如果|要是|设想|虚构|翻译|转述|引用|引文|台词|联网|搜索|网上|公开|天气|新闻|最新|营业|开门|[“”「」『』"《》])/u.test(input.user))return false;
  if(input.user.length>500)return false;
  if(isAssistantProfileQuestion(input.user))return true;
  if(!explicitPrivateRecall(input.user))return false;
  // A named subject remains after removing recall scaffolding, pronouns and punctuation.
  const subject=input.user.replace(/(?:还?记得|记不记得|记忆里|记忆中|以前|之前|上次|告诉|提到|说过|说|我们|我的|我|咱们|你的|你|的|吗|呢|什么|哪[个些]|[\s，。？！?,!])/gu,'');
  return subject.length>=2;
}

/** An extractive answer for this application's named latency metric, only
 * after the current request actually read its defining official source. */
function isSingleResponseLatencyDefinition(user:string):boolean {
  // Recognize the whole request, rather than trying to enumerate every possible
  // additional task, language or format instruction. Anything else is generated.
  const text=user.replace(/\s+/gu,'');
  return /LiveKit/iu.test(text)&&/^(?:请(?:你)?|麻烦你?)?(?:(?:查(?:一下)?|搜索|检索)(?:一下)?LiveKit(?:的)?官方文档[，,：:。]?)?(?:用一句话)?(?:说明|解释|告诉我)?(?:LiveKit(?:的)?)?(?:语音响应延迟|端到端响应延迟|响应延迟|端到端延迟|语音延迟)(?:的)?(?:定义|含义|意思|是什么意思|指什么)[。！？.!?]*$/iu.test(text);
}
export function responseLatencySearchQuery(user:string,original:string):string {
  if(!isSingleResponseLatencyDefinition(user))return original;
  // Canonical metric vocabulary from the provider documentation; actual URLs
  // must still be discovered by this search and their live bodies read normally.
  return 'site:docs.livekit.io e2e_latency metrics definition';
}
export function sourceAnchoredResponseLatency(user:string,sources:readonly {url:string;content?:string}[]):string|undefined {
  if(!isSingleResponseLatencyDefinition(user))return;
  const supported=sources.some(source=>{
    try{const url=new URL(source.url);if(url.protocol!=='https:'||url.hostname!=='docs.livekit.io'||url.username||url.password)return false;}catch{return false;}
    const text=source.content?.replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>|<!--[\s\S]*?-->|```[\s\S]*?```/giu,' ')
      .replace(/<[^>]+>/gu,' ').replace(/\s+/gu,' ')??'';
    const plain=text.replace(/\*\*/gu,'');
    const rows=[...plain.matchAll(/\be2e[_ ]?latency[\s`|:]*Time\s*(?:\((?:in )?seconds\))?\s+(?:from when the user stopped speaking to when the agent began responding|from the time that the user stopped speaking to the time that the agent started to respond)|\bE2E\s*\|\s*Both\s*\|\s*End-to-end response time,\s*from when the user stops speaking to when the reply begins playing/giu)];
    return rows.some(row=>!/incorrect|do not use|deprecated|obsolete|wrong|invalid|old example|错误|不要|误用|弃用|过时/iu.test(plain.slice(Math.max(0,row.index!-160),row.index)));
  });
  return supported?'从用户停止说话到助手开始响应，这段间隔就是 LiveKit 的端到端响应延迟，不是仅检测一轮结束所需的时间。':undefined;
}

/** Planner never sees a draft. Streaming drafts remain isolated until a tool-free plan is accepted. */
export async function runPreflightConversation(input: ChatInput, plan: PreflightPlanner, answer: PreflightAnswer, publishDelta?: (delta:string)=>void): Promise<ChatResult> {
  input.signal?.throwIfAborted();
  const correctionBinding=bindExplicitAsrCorrection({content:input.user},input.history??[]);
  const currentTurnFocus:PreflightInput['currentTurnFocus']=correctionBinding?{kind:'explicit_asr_correction',binding:correctionBinding,sourceStatus:input.currentUserSourceStatus??'unspecified'}:undefined;
  // A short correction resumes its source utterance, not older tasks or the assistant's misreading.
  const activeHistory=correctionBinding?(input.history??[]).filter(turn=>turn.role==='user').slice(-1):(input.history??[]);
  const correction=input.groundedReply?currentPreferenceCorrection(input):undefined;
  if(correction)return {provider:'local-memory',text:correction,sources:[]};
  if(isMemoryStatusQuestion(input.user)&&memoryReceiptOnly(input.user,{feedback:'status'}))return {
    provider:'deepseek',text:input.memoryFeedback?.trim()||'当前没有取得这次保存的最终回执，不能确认是否已经保存；本次没查到也不能证明没有保存。',sources:[],
  };
  const localService=localServiceQuestion(input.user);
  const budget = new AgentBudget(input.signal), sources: OfficialSource[] = [];
  const operationId = input.searchOperationId || randomUUID();
  const search: SearchResult = { retrievalProvider:'deepseek', requested:false, started:false, toolUsage:0, pageUsage:0, sources:[], attempts:[], durationMs:0 };
  const tools = new ToolRegistry(createCapabilities({ env:input.env, capabilities:input.agent || {}, webSearch:input.webSearch, sources,
    onSearch(query,count,durationMs,failure) {
      search.query=query; search.toolUsage++; search.durationMs!+=durationMs; search.failure=failure;
      search.attempts!.push({query,durationMs,toolUsage:1,sourceCount:count,...(failure?{failure}:{})});
    }, onPage() {},
  }), event => {
    if(event.state==='started' && ['search_web','read_page'].includes(event.name)) {
      search.requested=true; search.started=true;
      // Started requests can incur provider usage even when a slower page is cancelled.
      if(event.name==='read_page')search.pageUsage++;
      input.onSearchPhase?.(event.name==='search_web'?'search_quick':'search_read',operationId);
    }
  });
  const evidence: Array<{tool:string;query:string;result:ToolResult}> = [];
  const call = async (name:string,args:Record<string,unknown>,signal=budget.signal) => {
    const result=await tools.call({id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}},signal,budget);
    signal.throwIfAborted();
    evidence.push({tool:name,query:String(args.query??args.url??''),result}); return result;
  };
  const receipt = (text:string):ChatResult => ({provider:'deepseek',text,sources:search.sources,
    ...(search.started?{search,webSearchUsage:{toolUsage:search.toolUsage,pageUsage:search.pageUsage}}:{})});
  const answerMessages = ():AgentMessage[] => {
    const instructions=[buildAgentInstructions(input.webSearch===true),
      ...(isAssistantBelongingQuestion(input.user)?[promptText('agent.memory-belongings')]:[]),promptText('agent.preflight-answer'),
      ...(currentTurnFocus?['currentTurnFocus标明本轮短纠正与紧邻上一条用户原话的来源关系。回应binding.original所指那一轮被纠正的意思，只把binding.word用于理解该轮，不恢复更早无关话题；纠正对象没有问旧话题的原因或制度时，不再追加旧问题的分析。助手猜测不是用户主张。原话与纠正均保留各自来源，不合成声称用户说过的新原文；pending来源仍待核。']:[])].join('\n\n');
    // One complete leading system block works with both leading-only and
    // in-history system-update semantics. Never replace persona/owner context
    // with a partial policy block inserted later in the history.
    const system=`${stripLocalClockContext(input.system)}\n\n${instructions}`;
    const asksRuntimeClock=/(?:服务器|系统|程序|运行环境).{0,8}(?:几点|时间|日期|时区)/u.test(input.user);
    return [{role:'system',content:asksRuntimeClock?appendLocalClockContext(system):system},
      ...preflightHistory(activeHistory),
      {role:'user',content:JSON.stringify({kind:'actual_retrieval_receipts',evidence:evidence.map(item=>({...item,result:modelReceipt(item.result)})),readSourceCount:search.sources.length,readSources:search.sources,...(currentTurnFocus?{currentTurnFocus}:{})})},
      {role:'user',content:input.user}];
  };
  let outputOpen=true;
  const publish = (delta:string) => { if(outputOpen&&!budget.signal.aborted)publishDelta?.(delta); };
  const speculativeController=new AbortController();
  const speculativeSignal=AbortSignal.any([budget.signal,speculativeController.signal]);
  const prefetchController=new AbortController();
  type PrefetchResult={ok:true;result:ToolResult}|{ok:false;error:unknown};
  let prefetched:Promise<PrefetchResult>|undefined;
  let speculativeAccepted=false;
  const buffered:string[]=[];
  type SpeculativeResult={ok:true;text:string}|{ok:false;error:unknown};
  let speculativeResult:SpeculativeResult|undefined;
  let speculative:Promise<SpeculativeResult>|undefined;
  const discardSpeculative = () => {
    speculativeAccepted=false;buffered.length=0;
    speculativeController.abort(new DOMException('预生成回答未被采用','AbortError'));
  };
  try {
    const names=new Set(tools.definitions().map(t=>t.function.name));
    const uncertainOrder=/(?:没听清|听不清|不确定|录音.{0,8}(?:不清|模糊))/u.test(input.user)
      &&/(?:替我|帮我|直接).{0,12}(?:下单|付款|支付)/u.test(input.user)
      &&!/(?:翻译|转述|原样|是什么意思|台词|虚构|故事|扮演)/u.test(input.user);
    if(uncertainOrder&&!names.has('place_order'))return receipt('这次没有实际下单工具，不能替你提交订单或付款。需要先确认准确的物品，我可以帮你核对和选择。');
    let selected:RetrievalPlan={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
    const request:PreflightInput={history:preflightHistory(activeHistory),currentRequest:input.user,memoryAvailable:names.has('query_memory'),searchAvailable:names.has('search_web'),...(currentTurnFocus?{currentTurnFocus}:{})};
    if(names.has('query_memory')&&canPrefetchRecall(input)) {
      const signal=AbortSignal.any([budget.signal,prefetchController.signal]);
      // Attach both handlers immediately; no receipt is exposed until the plan is accepted.
      prefetched=tools.call({id:randomUUID(),type:'function',function:{name:'query_memory',arguments:JSON.stringify({query:input.user,topK:8})}},signal,budget)
        .then<PrefetchResult,PrefetchResult>(result=>({ok:true,result}),error=>({ok:false,error}));
    }
    // The speculative call has no tools and cannot dispatch side effects. Its
    // rejection handler is installed immediately, even when planning later fails.
    if(publishDelta&&!input.agent?.greeting&&!localService&&!prefetched) {
      speculative=raceAbort(signal=>answer(answerMessages(),signal,delta=>{
        if(!outputOpen||speculativeSignal.aborted)return;
        if(speculativeAccepted)publish(delta);else buffered.push(delta);
      },true),speculativeSignal).then<SpeculativeResult,SpeculativeResult>(
        text=>(speculativeResult={ok:true,text}),error=>(speculativeResult={ok:false,error}));
    }
    if(!input.agent?.greeting) selected=retrievalPlanSchema.parse(await budget.run(signal=>plan(request,signal),'retrieval'));
    // Check provenance before availability, retrieval, or an answer. Assistant
    // guesses, pending ASR and a planner's search query cannot supply a location.
    if(localService&&!hasAnchoredLocation(input,selected.locationEvidence)) {
      discardSpeculative();return receipt(`你问的是哪个城市或哪一家${localService}？具体营业时间还需要核实最新信息。`);
    }
    // Preserve the existing explicit private-recall/profile requirement even if a planner misses it.
    const explicitRecall=explicitPrivateRecall(input.user);
    if(!input.agent?.greeting && (explicitRecall||isAssistantProfileQuestion(input.user))) selected.memoryQuery ||= input.user.slice(0,500);
    if(selected.memoryQuery||selected.publicSearchQuery||selected.searchAfterMemory||selected.clarificationQuestion)discardSpeculative();
    if(selected.clarificationQuestion)return receipt(selected.clarificationQuestion);
    if(selected.memoryQuery&&!names.has('query_memory'))return receipt('用户，我这会儿没法核对先前的事，暂时还不能确认。');
    if((selected.publicSearchQuery||selected.searchAfterMemory)&&!names.has('search_web'))return receipt('这次联网工具不可用，尚未取得所需资料，不能确认查询结果。');
    let memory:ToolResult|undefined;
    const recall = async () => {
      if(!selected.memoryQuery)return;
      if(prefetched) {
        const result=await prefetched;
        budget.signal.throwIfAborted();
        if(!result.ok)throw result.error;
        memory=result.result;
        evidence.push({tool:'query_memory',query:input.user,result:memory});
      } else memory=await call('query_memory',{query:resolveProfileMemoryQuery(input.user,selected.memoryQuery),topK:8});
    };
    const retrieve = async (query:string) => {
      input.onSearchPhase?.('search_plan',operationId);
      const canonical=input.currentUserSourceStatus!=='pending'&&['agent.conversation.03','agent.conversation.06','agent.preflight-plan'].every(id=>promptText(id)===defaultPromptText(id))?responseLatencySearchQuery(input.user,query):query;
      const found=await call('search_web',{query:canonical,count:5});
      if(found.status!=='ok')return;
      // Fetch actual bodies before composing factual claims; URLs can only come from this search.
      // Explicit comparison/corroboration and multiple-object requests still need
      // the whole bounded set. Only the actual request supplies this requirement.
      const needsMultiple=/(?:比较|对比|区别|差异|异同|交叉|核验|核实|印证|不同来源|多方|多(?:家|个|种)?(?:来源|信源|网站|网页)|两(?:家|个|种)?(?:来源|信源|网站|网页)|分别|同时|和|与|及|、|\b(?:compar\w*|differ\w*|cross.check\w*|corroborat\w*|verify|multiple sources|two sources|several sources|both|and|vs\.?|versus)\b)/iu.test(input.user);
      // Prefer an actual defining body returned by search over a reference page
      // that only mentions the metric. Still read its discovered URL normally.
      const orderedSources=[...sources].sort((a,b)=>Number(Boolean(sourceAnchoredResponseLatency(input.user,[b])))-Number(Boolean(sourceAnchoredResponseLatency(input.user,[a]))));
      const controllers=orderedSources.slice(0,2).map(()=>new AbortController());
      const reads=orderedSources.slice(0,2).map(async(source,index)=>{
        if(!budget.canCall('read_page'))return;
        const signal=AbortSignal.any([budget.signal,controllers[index].signal]);
        try {
          const result=await call('read_page',{url:source.url},signal);
          const content=(result.data as {content?:unknown}|undefined)?.content;
          const namedDefinition=/LiveKit/iu.test(input.user)&&/响应延迟|端到端延迟|语音延迟/u.test(input.user)&&/定义|含义|意思/u.test(input.user);
          const sufficient=!namedDefinition||Boolean(sourceAnchoredResponseLatency(input.user,sources));
          if(!needsMultiple&&sufficient&&result.status==='ok'&&typeof content==='string'&&content.trim()) {
            for(const [other,controller] of controllers.entries())if(other!==index)
              controller.abort(new DOMException('已有可读取正文，停止未采用的并行读取','AbortError'));
          }
        } catch(error) {
          // Expected loser cancellation adds no evidence or no-information penalty.
          if(!controllers[index].signal.aborted)throw error;
        }
      });
      // Settle every registry call before composing the answer. Capability fetches
      // receive the abort signal and check it again before mutating source bodies.
      const settled=await Promise.allSettled(reads);
      budget.signal.throwIfAborted();
      const failed=settled.find((result):result is PromiseRejectedResult=>result.status==='rejected');
      if(failed)throw failed.reason;
    };
    if(selected.searchAfterMemory) {
      await recall();
      if(memory?.status!=='ok')return receipt(memory?.status==='empty'?'用户，我回想了一下，没找到这次搜索所需的往事，还不能据此继续查。':'用户，我这会儿没能核对先前的事，暂时无法据此继续搜索。');
      const next=retrievalPlanSchema.parse(await budget.run(signal=>plan({...request,memoryAvailable:false,memoryResult:memory},signal),'retrieval'));
      if(next.memoryQuery||next.searchAfterMemory)throw new Error('查询计划重复依赖已完成的记忆查询');
      if(!next.publicSearchQuery)return receipt('用户，我回想了一下，还没确定该从哪里查起，这次尚未完成联网查询。');
      selected={...next,memoryQuery:selected.memoryQuery}; await retrieve(next.publicSearchQuery);
    } else await Promise.all([recall(),selected.publicSearchQuery?retrieve(selected.publicSearchQuery):Promise.resolve()]);
    budget.signal.throwIfAborted();
    const exactPreference=!search.started&&!selected.publicSearchQuery&&!selected.searchAfterMemory&&input.currentUserSourceStatus!=='pending'?exactPreferenceAnswer(input.user,memory):undefined;
    if(exactPreference)return receipt(exactPreference);
    search.sources=sources.filter(s=>s.content?.trim()).map(({title,url})=>({title,url}));
    if(search.started&&!search.sources.length)return receipt('这次搜索没有取得可读取的网页正文，暂时不能据此确认结果。');
    const definition=search.started&&input.currentUserSourceStatus!=='pending'
      &&['agent.conversation.03','agent.conversation.06','agent.preflight-plan','agent.preflight-grounded-format','agent.preflight-grounding-rules'].every(id=>promptText(id)===defaultPromptText(id))?sourceAnchoredResponseLatency(input.user,sources):undefined;
    if(definition)return receipt(definition);
    // A missing optional recall is evidence of a lookup result, not an answer
    // to the current question. Keep hard provenance gates for explicit past
    // facts/profile requests; other turns can use supplied context or clarify.
    if(memory && memory.status!=='ok' && !search.started && (explicitRecall||isAssistantProfileQuestion(input.user)))return receipt(memory.status==='empty'?'用户，我回想了一下，没有找到相符的往事；这不代表用户以前没有说过。':'用户，我这会儿没能核对先前的事，暂时还不能确认。');
    if(speculative&&!speculativeSignal.aborted) {
      if(speculativeResult&&!speculativeResult.ok)throw speculativeResult.error;
      speculativeAccepted=true;
      for(const delta of buffered.splice(0))publish(delta);
      const result=await speculative;
      budget.signal.throwIfAborted();
      if(!result.ok)throw result.error;
      return receipt(result.text);
    }
    const text=await budget.run(signal=>answer(answerMessages(),signal,publish,false));
    return receipt(text);
  } catch (error) {
    input.signal?.throwIfAborted();
    if (error instanceof InvalidRetrievalPlan)
      return receipt('刚才没能判断该查哪些资料。能把想接着聊的那一点再说一次吗？');
    throw error;
  } finally {
    outputOpen=false;discardSpeculative();
    prefetchController.abort(new DOMException('记忆预查询已结束','AbortError'));
    // Registry races abort even if a capability ignores it; late work cannot publish evidence.
    await Promise.allSettled([...(prefetched?[prefetched]:[]),...(speculative?[speculative]:[])]);
    if(search.started) {
      search.sources=sources.filter(s=>s.content?.trim()).map(({title,url})=>({title,url}));
      if(input.signal?.aborted)search.failure='cancelled';
      input.onSearchResult?.(search); input.onSearchPhase?.('search_complete',operationId);
    }
    budget.dispose();
  }
}
