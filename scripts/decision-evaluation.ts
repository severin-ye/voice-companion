/** Private, offline-by-default paired decision benchmark. Never imports runtime DB or dotenv.
 * Run with `npx tsx scripts/decision-evaluation.ts INPUT.jsonl PRIVATE_OUTPUT_DIR`.
 * Explicit env: DECISION_EVAL_ENABLE=1, DECISION_EVAL_DEEPSEEK_KEY,
 * DECISION_EVAL_ALI_API_KEY, DECISION_EVAL_ALI_ENDPOINT (full SystemOne URL),
 * DECISION_EVAL_PRICES_JSON={baseline:{input,output,cacheInput},ali:{input,output}}.
 * Rates are CNY/million tokens, explicitly including zero for confirmed free service.
 * Set DECISION_EVAL_ALI_INPUT_BOUND to a verified model input-token ceiling.
 * Output contains queries and must remain private. No retry, no online switch.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { promptText } from '../shared/prompt-runtime.js';
import { deepseekJson } from '../server/deepseek-tools.js';

export const sampleSchema = z.object({ id:z.string().min(1), history:z.array(z.object({role:z.enum(['user','assistant']),content:z.string()})), currentRequest:z.string(), candidate:z.string(), sampleType:z.enum(['historical-final-replay','captured-unpublished-candidate','synthetic']).default('historical-final-replay'),labelSource:z.enum(['human-gold','reference','unverified']).default('unverified'), expected:z.object({memory:z.boolean(),search:z.boolean()}).optional() });
export type Sample = z.infer<typeof sampleSchema>;
export const planSchema = z.object({memory:z.object({required:z.boolean(),query:z.string().trim().min(1).max(500).optional()}).strict(),search:z.discriminatedUnion('action',[z.object({action:z.literal('answer'),query:z.string().optional()}).strict(),z.object({action:z.literal('search'),query:z.string().trim().min(1).max(128)}).strict()])}).strict();
export type Decision = {memory:boolean;search:boolean};
export type Price = {input:number;output:number;cacheInput?:number};
export type Transport = (body:Record<string,unknown>,signal:AbortSignal)=>Promise<any>;
export type Arm = 'baseline'|'ali';
export type Options = {directory:string;limitCny?:number;timeoutMs?:number;prices:Record<Arm,Price>;transports:Record<Arm,Transport>;aliInputBound:number; baselineModel?:string; provenance?:string};
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validNumber=(n:unknown):n is number=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
const token=(n:unknown):n is number=>validNumber(n)&&Number.isSafeInteger(n);
const rules=()=>({memory:promptText('agent.conversation.03'),search:promptText('agent.conversation.06')});
export function baselineRequest(sample:Sample,model='deepseek-flash') {
  const r=rules(); const name='resolve_conversation_obligations';
  return {model,thinking:{type:'disabled'},max_tokens:2048,messages:[{role:'system',content:[r.memory,r.search,'本次将上述两个独立判断合并，只调用resolve_conversation_obligations一次（替代上述单独函数名）。memory字段遵守记忆判断规则，search字段遵守公开搜索规则；即使需要记忆也须独立判断搜索。禁止将私人历史、记忆或人设写入公开query。'].join('\n')},{role:'user',content:JSON.stringify({history:sample.history,currentRequest:sample.currentRequest,candidate:sample.candidate})}],tools:[{type:'function',function:{name,description:`${promptText('agent.conversation.04')}\n${promptText('agent.conversation.07')}`,parameters:{type:'object',...z.toJSONSchema(planSchema)}}}],tool_choice:{type:'function',function:{name}}};
}
export function aliRequest(sample:Sample) {
  const r=rules();
  const output='本次仅判定是否需要执行，使用choice的yes/no取代上述函数输出约定；不生成查询词、不调用工具。';
  return {model:'decision-model-preview',state:{history:sample.history,currentRequest:sample.currentRequest,candidate:sample.candidate},questions:{memory:{type:'choice',instructions:r.memory+'\n'+output,criteria:{yes:'必须查询已有记忆',no:'无需查询'}},search:{type:'choice',instructions:r.search+'\n'+output,criteria:{yes:'必须搜索外部资料',no:'无需搜索'}}}};
}
export function parseDecision(arm:Arm,payload:any):{decision:Decision;plan?:z.infer<typeof planSchema>;answers?:unknown} {
  if(arm==='baseline') {
    const message=payload?.choices?.[0]?.message,calls=message?.tool_calls;
    if(!Array.isArray(calls)||calls.length!==1||calls[0]?.function?.name!=='resolve_conversation_obligations')throw new Error('invalid_baseline_tool_protocol');
    const plan=planSchema.parse(JSON.parse(calls[0].function.arguments));
    return {decision:{memory:plan.memory.required,search:plan.search.action==='search'},plan};
  }
  const a=payload?.answers;
  for(const key of ['memory','search'])if(a?.[key]?.type!=='choice'||!['yes','no'].includes(a[key].choice))throw new Error('invalid_systemone_protocol');
  return {decision:{memory:a.memory.choice==='yes',search:a.search.choice==='yes'},answers:a};
}
export function tokenUsage(arm:Arm,payload:any) {
  const u=payload?.usage;
  return arm==='baseline'?{input:u?.prompt_tokens,output:u?.completion_tokens,cacheHit:u?.prompt_cache_hit_tokens,cacheMiss:u?.prompt_cache_miss_tokens}:{input:u?.input_tokens,output:u?.output_tokens??0,cacheHit:undefined,cacheMiss:undefined};
}
export function chargeMicro(price:Price,input:number,output:number,cacheHit=0):number {
  if(!validNumber(price.input)||!validNumber(price.output)||(price.cacheInput!==undefined&&!validNumber(price.cacheInput))||!token(input)||!token(output)||!token(cacheHit)||cacheHit>input)throw new Error('unknown_price_or_usage');
  return Math.ceil((input-cacheHit)*price.input+cacheHit*(price.cacheInput??price.input)+output*price.output);
}
type Entry={key:string;arm:Arm;sampleId:string;reserve:number;charged?:number;state:'pending'|'settled';receipt?:Record<string,unknown>};
type Journal={version:1;fingerprint:string;limit:number;entries:Entry[]};
/** Sequential locked runner. Pending requests are conservatively spent and never replayed.
 * A changed input/prompt/config refuses resume rather than silently comparing unlike arms. */
export async function runPaired(samples:Sample[],options:Options) {
  samples=samples.map(s=>sampleSchema.parse(s));
  if(new Set(samples.map(s=>s.id)).size!==samples.length)throw new Error('duplicate_sample_id');
  const limit=options.limitCny??5;
  if(!Number.isFinite(limit)||limit<=0||limit>5||!token(options.aliInputBound)||options.aliInputBound===0)throw new Error('invalid_budget_or_model_bound');
  for(const p of Object.values(options.prices))chargeMicro(p,0,0);
  const directory=resolve(options.directory);mkdirSync(directory,{recursive:true,mode:0o700});
  const lock=resolve(directory,'decision-evaluation.lock'); const fd=openSync(lock,'wx',0o600);
  try {
    const path=resolve(directory,'decision-evaluation-budget.json'); const receipts=resolve(directory,'decision-evaluation-results.jsonl');
    const fingerprint=hash({samples,rules:rules(),description:[promptText('agent.conversation.04'),promptText('agent.conversation.07')],prices:options.prices,model:options.baselineModel??'deepseek-flash',aliInputBound:options.aliInputBound,provenance:options.provenance});
    const journal:Journal=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):{version:1,fingerprint,limit:Math.floor(limit*1e6),entries:[]};
    if(journal.version!==1||journal.fingerprint!==fingerprint||journal.limit!==Math.floor(limit*1e6)||!Array.isArray(journal.entries)||journal.entries.some(e=>!token(e.reserve)||!['pending','settled'].includes(e.state)||(e.charged!==undefined&&(!token(e.charged)||e.charged>e.reserve))))throw new Error('journal_mismatch_or_corruption');
    const save=()=>{const temp=path+'.tmp';writeFileSync(temp,JSON.stringify(journal,null,2),{mode:0o600});renameSync(temp,path);};
    const logged=new Set(existsSync(receipts)?readFileSync(receipts,'utf8').split('\n').filter(Boolean).map(s=>JSON.parse(s).key):[]);
    // Recover the narrow crash window between durable settlement and JSONL append.
    for(const e of journal.entries)if(e.receipt&&!logged.has(e.key)){appendFileSync(receipts,JSON.stringify(e.receipt)+'\n',{mode:0o600});logged.add(e.key);}
    if(journal.entries.some(e=>e.state==='pending'))throw new Error('pending_call_spent_requires_manual_review_no_replay');
    for(const [sampleIndex,sample] of samples.entries())for(const arm of (sampleIndex%2?['ali','baseline']:['baseline','ali']) as Arm[]) {
      const key=hash({fingerprint,id:sample.id,arm});if(journal.entries.some(e=>e.key===key))continue;
      const body=arm==='baseline'?baselineRequest(sample,options.baselineModel):aliRequest(sample);
      // DeepSeek uses the existing observed client's byte/framing overestimate.
      const inputBound=arm==='baseline'?Buffer.byteLength(JSON.stringify(body),'utf8')*2+4096+1024:options.aliInputBound;
      const outputBound=arm==='baseline'?2048:0;
      const reserve=Math.ceil(chargeMicro(options.prices[arm],inputBound,outputBound)*1.1);
      const used=journal.entries.reduce((n,e)=>n+(e.charged??e.reserve),0);
      if(used+reserve>journal.limit)throw new Error('evaluation_budget_exhausted_request_not_sent');
      const entry:Entry={key,arm,sampleId:sample.id,reserve,state:'pending'};journal.entries.push(entry);save();
      const startedAt=new Date().toISOString(),start=performance.now();let receipt:Record<string,unknown>;
      let verifiedUsage:ReturnType<typeof tokenUsage>|undefined;
      const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),options.timeoutMs??30000);
      try {
        // Race also bounds injected transports that ignore AbortSignal. Never retry.
        const payload=await Promise.race([options.transports[arm](body,controller.signal),new Promise<never>((_,reject)=>controller.signal.addEventListener('abort',()=>reject(new Error('timeout')),{once:true}))]);
        const elapsedMs=performance.now()-start; const usage=tokenUsage(arm,payload);
        if(!token(usage.input)||!token(usage.output)||usage.input>inputBound||usage.output>outputBound)throw new Error('usage_unverifiable');
        const charged=chargeMicro(options.prices[arm],usage.input,usage.output,usage.cacheHit??0);
        if(charged>reserve)throw new Error('usage_exceeds_reserve');entry.charged=charged;verifiedUsage=usage;
        // A valid billing receipt survives a malformed decision. Protocol failure
        // is a quality failure, not evidence that the provider usage is missing.
        const result=parseDecision(arm,payload);
        receipt={key,sampleId:sample.id,sampleType:sample.sampleType,labelSource:sample.labelSource,arm,phase:'decision_only_candidate_already_generated',startedAt,elapsedMs,status:'ok',...result,usage,providerLatencyMs:payload.latency_ms,costCny:charged/1e6,costBasis:'verified_explicit_rates',queryGeneration:arm==='baseline'?'included_in_combined_decision':'not_generated_requires_followup',...(sample.expected?{expected:sample.expected,labelAgreement:result.decision.memory===sample.expected.memory&&result.decision.search===sample.expected.search}:{})};
      } catch(error) {
        entry.charged??=reserve;
        receipt={key,sampleId:sample.id,sampleType:sample.sampleType,labelSource:sample.labelSource,arm,phase:'decision_only_candidate_already_generated',startedAt,elapsedMs:performance.now()-start,status:'error',errorCode:controller.signal.aborted?'timeout':error instanceof z.ZodError?'invalid_schema':error instanceof Error&&/^[a-z_0-9]+$/.test(error.message)?error.message:'request_or_protocol_error',costCny:entry.charged/1e6,costBasis:verifiedUsage?'verified_explicit_rates':'reserved_upper_bound',...(verifiedUsage?{usage:verifiedUsage}:{}),...(sample.expected?{expected:sample.expected,labelAgreement:false}:{})};
      } finally {clearTimeout(timer);}
      entry.state='settled';entry.receipt=receipt;save();appendFileSync(receipts,JSON.stringify(receipt)+'\n',{mode:0o600});
      // Invalid/missing usage could indicate invalid cost assumptions: stop safely.
      if(['usage_unverifiable','usage_exceeds_reserve','unknown_price_or_usage'].includes(String(receipt.errorCode)))throw new Error('evaluation_usage_unverifiable_stopped');
      if(['provider_http_401','provider_http_403','provider_http_404','provider_http_429'].includes(String(receipt.errorCode)))throw new Error('evaluation_provider_access_stopped');
    }
    return {calls:journal.entries.length,committedCny:journal.entries.reduce((n,e)=>n+(e.charged??e.reserve),0)/1e6,receipts};
  } finally {closeSync(fd);unlinkSync(lock);}
}
export function explicitTransports(env:NodeJS.ProcessEnv):Record<Arm,Transport> {
  const endpoint=env.DECISION_EVAL_ALI_ENDPOINT;
  if(env.DECISION_EVAL_ENABLE!=='1'||!env.DECISION_EVAL_DEEPSEEK_KEY||!env.DECISION_EVAL_ALI_API_KEY||!endpoint)throw new Error('explicit_authorization_endpoint_and_keys_required');
  const url=new URL(endpoint);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!url.pathname.endsWith('/compatible-mode/v1/systemone'))throw new Error('invalid_explicit_systemone_endpoint');
  return {baseline:(body,signal)=>deepseekJson('https://api.deepseek.com/chat/completions',env.DECISION_EVAL_DEEPSEEK_KEY!,body,signal),ali:async(body,signal)=>{const response=await fetch(url,{method:'POST',redirect:'error',headers:{Authorization:`Bearer ${env.DECISION_EVAL_ALI_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify(body),signal});if(!response.ok){await response.body?.cancel();throw new Error('provider_http_'+response.status);}const text=await response.text();if(text.length>1000000)throw new Error('provider_response_too_large');return JSON.parse(text);}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [input,directory]=process.argv.slice(2);if(!input||!directory)throw new Error('usage_input_jsonl_private_output_directory');
  const samples=readFileSync(input,'utf8').split('\n').filter(s=>s.trim()).map(s=>sampleSchema.parse(JSON.parse(s)));
  const options:Options={directory,prices:JSON.parse(process.env.DECISION_EVAL_PRICES_JSON??'null'),aliInputBound:Number(process.env.DECISION_EVAL_ALI_INPUT_BOUND),transports:explicitTransports(process.env),provenance:process.env.DECISION_EVAL_PROVENANCE};
  console.log(JSON.stringify(await runPaired(samples,options)));
}
