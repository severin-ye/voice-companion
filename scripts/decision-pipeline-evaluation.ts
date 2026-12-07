/** Isolated full-loop comparison. No credentials, runtime files, CLI, retries or production switch.
 * Transports MUST reserve/settle their own durable budget before dispatch. This module
 * only sums their receipts; it never charges again. Run arms sequentially. Tool wrapper
 * must meter the existing official Search/Fetch HTTP calls (not model tool intents).
 * Existing AgentBudget caps Search at 3 and Fetch at 4 per arm, with no HTTP retries.
 */
import {performance} from 'node:perf_hooks';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {runAgentConversation} from '../server/agent/conversation.js';
import {normalizeModelStep, type AgentModel, type AgentMessage, type ModelStep} from '../server/agent/loop.js';
import type {ChatInput, ChatResult} from '../server/chat.js';
import {aliRequest, parseDecision, type Arm, type Decision} from './decision-evaluation.js';

export type PipelinePhase = 'answer'|'baseline-decision'|'ali-decision'|'query-generation'|'tool.search'|'tool.fetch'|'memory'|'memory.embedding';
/** verified CNY (including explicit zero) or conservative reserved upper bound. */
export type MeterReceipt = {costCny:number; basis:'verified'|'reserved-upper-bound'; usage?:Record<string,unknown>; requestId?:string};
export type MeteredResponse = {payload:any; receipt?:MeterReceipt};
export type PipelineTransport = (body:Record<string,unknown>, signal:AbortSignal, phase:PipelinePhase)=>Promise<MeteredResponse>;
export type PhaseRecord = {phase:PipelinePhase; startedAt:string; elapsedMs:number; status:'ok'|'error'; receipt?:MeterReceipt; error?:string};
export type PipelineEvent = {kind:'request'|'decision'|'fallback'|'phase'; phase?:PipelinePhase; data:unknown};
export type PipelineOptions = {
  deepseek:PipelineTransport;
  ali:PipelineTransport;
  /** Parent owns real tool budget/HTTP instrumentation. It calls report once per
   * actual HTTP attempt, including failures. Do not install global fetch concurrently.
   * Existing createCapabilities -> officialTool -> withUsageBudget is retained. */
  withToolAccounting?: <T>(run:()=>Promise<T>, report:(record:PhaseRecord)=>void)=>Promise<T>;
  /** Explicit receipt for a local read-only memory lookup; omit if its cost is unknown. */
  readOnlyMemoryReceipt?:MeterReceipt;
  onEvent?:(event:PipelineEvent)=>void;
};
export type PipelineResult = {
  arm:Arm; status:'ok'|'unverified-cost'|'error'; result?:ChatResult; error?:string;
  elapsedMs:number; phases:PhaseRecord[]; decisions:Array<{name:string; state:unknown; decision?:Decision; plan?:unknown; source:'baseline'|'ali'}>;
  fallbacks:Array<{name:string; reason:string}>;
  cost:{cny:number|null; knownCny:number; complete:boolean; hasUpperBounds:boolean};
  calls:Partial<Record<PipelinePhase,number>>;
};
const obligations = new Set(['resolve_conversation_obligations','resolve_memory_obligation','resolve_search_obligation']);
const safeError=(error:unknown)=>error instanceof Error ? error.name+': '+error.message : String(error);
const validReceipt=(receipt:MeterReceipt|undefined):receipt is MeterReceipt=>Boolean(receipt && Number.isFinite(receipt.costCny) && receipt.costCny>=0 && ['verified','reserved-upper-bound'].includes(receipt.basis));

/** Same non-streaming request and refusal handling as server/chat.ts. */
export function faithfulDeepseekBody(messages:AgentMessage[], definitions:Parameters<AgentModel>[1]) {
  return {model:'deepseek-flash',thinking:{type:'disabled'},messages,max_tokens:2048,
    ...(definitions.length?{tools:definitions,tool_choice:obligations.has(definitions[0]?.function.name)?{type:'function',function:{name:definitions[0].function.name}}:'auto'}:{})};
}
function stepFromPayload(payload:any, definitions:Parameters<AgentModel>[1]):ModelStep {
  const choice=payload?.choices?.[0];
  if(choice?.message?.refusal || choice?.finish_reason==='content_filter')throw new Error('DeepSeek 未能提供本次回答');
  return normalizeModelStep(choice?.message || {},definitions);
}
function decisionFromPlan(name:string, plan:any):Decision {
  return {memory:name!=='resolve_search_obligation' && plan?.memory?.required===true,
    search:name!=='resolve_memory_obligation' && plan?.search?.action==='search'};
}

export async function runPipelineArm(input:ChatInput, arm:Arm, options:PipelineOptions):Promise<PipelineResult> {
  // Prevent a caller from accidentally making unmetered real web-tool requests.
  if(input.webSearch===true && !options.withToolAccounting)throw new Error('tool_accounting_wrapper_required');
  const start=performance.now(), phases:PhaseRecord[]=[], decisions:PipelineResult['decisions']=[], fallbacks:PipelineResult['fallbacks']=[];
  const event=(e:PipelineEvent)=>options.onEvent?.(e);
  const report=(record:PhaseRecord)=>{phases.push(record);event({kind:'phase',phase:record.phase,data:record});};
  const call=async(phase:PipelinePhase, transport:PipelineTransport, body:Record<string,unknown>, signal:AbortSignal)=>{
    const began=performance.now(), startedAt=new Date().toISOString();let recorded=false;
    event({kind:'request',phase,data:body});
    try {
      const response=await transport(body,signal,phase);
      report({phase,startedAt,elapsedMs:performance.now()-began,status:'ok',receipt:response.receipt});recorded=true;
      signal.throwIfAborted(); return response.payload;
    } catch(error) {
      // Transport errors can carry a settled conservative receipt. Missing means unknown.
      const receipt=(error as {receipt?:MeterReceipt})?.receipt;
      // A late abort after a successful response must not duplicate its charged receipt.
      if(!recorded)report({phase,startedAt,elapsedMs:performance.now()-began,status:'error',receipt,error:safeError(error)});
      throw error;
    }
  };
  const baseline:AgentModel=async(messages,definitions,signal)=>stepFromPayload(await call(obligations.has(definitions[0]?.function.name)?'baseline-decision':'answer',options.deepseek,faithfulDeepseekBody(messages,definitions),signal),definitions);
  const model:AgentModel=async(messages,definitions,signal)=>{
    const name=definitions[0]?.function.name;
    if(!obligations.has(name))return baseline(messages,definitions,signal);
    const state=JSON.parse(messages[1].content || '{}');
    if(arm==='baseline') {
      const step=await baseline(messages,definitions,signal);
      let plan:unknown;try{plan=JSON.parse(step.tool_calls?.[0]?.function.arguments || 'null');}catch{}
      const normalized=name==='resolve_conversation_obligations'?plan:name==='resolve_memory_obligation'?{memory:plan}:{search:plan};
      const entry={name,state,decision:decisionFromPlan(name,normalized),plan,source:'baseline' as const};decisions.push(entry);event({kind:'decision',data:entry});return step;
    }
    let decision:Decision;
    try {
      const body=aliRequest({id:'pipeline',sampleType:'synthetic',labelSource:'unverified',history:state.history,currentRequest:state.currentRequest,candidate:state.candidate});
      // Keep only the question being rechecked after recall. Never pay/rejudge the other.
      if(name==='resolve_search_obligation')delete (body.questions as Partial<typeof body.questions>).memory;
      if(name==='resolve_memory_obligation')delete (body.questions as Partial<typeof body.questions>).search;
      const payload=await call('ali-decision',options.ali,body,signal);
      if(name==='resolve_conversation_obligations')decision=parseDecision('ali',payload).decision;
      else {
        const field=name==='resolve_memory_obligation'?'memory':'search';const answer=payload?.answers?.[field];
        if(answer?.type!=='choice'||!['yes','no'].includes(answer.choice))throw new Error('invalid_systemone_protocol');
        decision={memory:field==='memory'&&answer.choice==='yes',search:field==='search'&&answer.choice==='yes'};
      }
    } catch(error) {
      signal.throwIfAborted();
      const fallback={name,reason:safeError(error)};fallbacks.push(fallback);event({kind:'fallback',data:fallback});
      const step=await baseline(messages,definitions,signal);
      const entry={name,state,source:'baseline' as const,plan:step};decisions.push(entry);event({kind:'decision',data:entry});return step;
    }
    const aliEntry:PipelineResult['decisions'][number]={name,state,decision,source:'ali'};decisions.push(aliEntry);event({kind:'decision',data:{...aliEntry}});
    // The generator has no action/required fields: it cannot change Ali's decision.
    let queries:{memory?:string;search?:string}={};
    if(decision.memory || decision.search) {
      const shape:Record<string,z.ZodString>={};if(decision.memory)shape.memory=z.string().trim().min(1).max(500);if(decision.search)shape.search=z.string().trim().min(1).max(128);const schema=z.object(shape).strict();
      const queryTool:Parameters<AgentModel>[1][number]={type:'function',function:{name:'generate_selected_queries',description:'只为已选执行项生成查询词，禁止重新判断是否执行。公开搜索词禁止包含私人历史、记忆或人设。',parameters:{type:'object',...z.toJSONSchema(schema)}}};
      const payload=await call('query-generation',options.deepseek,{...faithfulDeepseekBody([{role:'system',content:messages[0].content+'\n执行项已经确定。只生成已选项的查询词，不得重新判断，不返回required或action。公开搜索不得泄露私人信息。'},{role:'user',content:JSON.stringify({...state,selected:decision})}],[queryTool]),tool_choice:{type:'function',function:{name:'generate_selected_queries'}}},signal);
      const step=stepFromPayload(payload,[queryTool]);
      if(step.tool_calls?.length!==1 || step.tool_calls[0].function.name!=='generate_selected_queries')throw new Error('invalid_query_generation_protocol');
      queries=schema.parse(JSON.parse(step.tool_calls[0].function.arguments));
    }
    const memory={required:decision.memory,...decision.memory?{query:queries.memory}:{}},search=decision.search?{action:'search',query:queries.search}:{action:'answer'};
    const plan=name==='resolve_conversation_obligations'?{memory,search}:name==='resolve_memory_obligation'?memory:search;
    aliEntry.plan=plan;event({kind:'decision',data:{...aliEntry}});
    return {tool_calls:[{id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(plan)}}]};
  };
  let result:ChatResult|undefined,error:string|undefined;
  const capabilities={...input.agent,...input.agent?.queryMemory?{queryMemory:async(...args:Parameters<NonNullable<NonNullable<ChatInput['agent']>['queryMemory']>>)=>{
    const began=performance.now(),startedAt=new Date().toISOString();
    try {const value=await input.agent!.queryMemory!(...args);report({phase:'memory',startedAt,elapsedMs:performance.now()-began,status:'ok',receipt:options.readOnlyMemoryReceipt});return value;}
    catch(cause){report({phase:'memory',startedAt,elapsedMs:performance.now()-began,status:'error',receipt:options.readOnlyMemoryReceipt,error:safeError(cause)});throw cause;}
  }}:{}};
  try {
    const run=()=>runAgentConversation({...input,agent:capabilities},'deepseek',model);
    result=await (options.withToolAccounting?options.withToolAccounting(run,report):run());
  } catch(cause) {error=safeError(cause);}
  const complete=phases.every(p=>validReceipt(p.receipt));
  const knownCny=phases.reduce((sum,p)=>sum+(validReceipt(p.receipt)?p.receipt.costCny:0),0);
  const calls:PipelineResult['calls']={};for(const p of phases)calls[p.phase]=(calls[p.phase]??0)+1;
  // Actual Search/Fetch attempts can fail before ChatResult counters are updated.
  // The accounting wrapper owns those attempts; detect successful unreported calls.
  const toolsCovered=!result?.webSearchUsage || ((calls['tool.search']??0)>=result.webSearchUsage.toolUsage && (calls['tool.fetch']??0)>=result.webSearchUsage.pageUsage);
  const verified=complete&&toolsCovered;
  return {arm,status:error?'error':verified?'ok':'unverified-cost',result,error,elapsedMs:performance.now()-start,phases,decisions,fallbacks,calls,cost:{cny:verified?knownCny:null,knownCny,complete:verified,hasUpperBounds:phases.some(p=>p.receipt?.basis==='reserved-upper-bound')}};
}

/** Same state, alternating order by supplied index, no implicit replay/resume. Parent
 * persists each arm before calling again; historical final answers are not candidates. */
export async function runPipelinePair(input:ChatInput,options:PipelineOptions,index=0) {
  const order:Arm[]=index%2?['ali','baseline']:['baseline','ali'];
  const results:Partial<Record<Arm,PipelineResult>>={};
  for(const arm of order)results[arm]=await runPipelineArm(input,arm,options);
  return results as Record<Arm,PipelineResult>;
}
