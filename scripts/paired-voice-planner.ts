/** Experiment-only adapter. Production defaults remain in chat.ts. No network is started here. */
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { PreflightPlannerFactory } from '../server/chat.js';
import type { PreflightInput, RetrievalPlan } from '../server/agent/preflight.js';
import { isAssistantProfileQuestion } from '../shared/memory-query-intent.js';
import { buildPreflightAliRequest, parsePreflightAliDecision, type Decision, type MeteredTransport, type MeteredReceipt } from './preflight-decision-evaluation.js';

export type PairedVoicePlanRecord = {
  arm:'deepseek'|'ali'; stage:'initial'|'after_memory'; input:PreflightInput; inputHash:string; transcript:string;
  status:'ok'|'error'; decision:Decision|null; effectiveDecision:Decision|null; plan:RetrievalPlan|null;
  deterministicRecallOverride:boolean; classificationMs:number; queryPreparationMs:number; totalMs:number;
  receipt?:MeteredReceipt; error?:string;
};
export type PairedVoicePlannerOptions = {
  arm:'deepseek'|'ali';
  /** Must reserve the caller's shared budget BEFORE issuing the actual SystemOne request. No default transport. */
  aliTransport?:MeteredTransport;
  onPlan:(record:PairedVoicePlanRecord)=>void;
  now?:()=>number;
};
const decisionOf=(p:RetrievalPlan):Decision=>({memory:p.memoryQuery!==null,search:p.publicSearchQuery!==null||p.searchAfterMemory});
const same=(a:Decision,b:Decision)=>a.memory===b.memory&&a.search===b.search;

/** Both arms receive the identical production PreflightInput, tools, and final answer path.
 * Dependency continuation always uses native DeepSeek with actual memoryResult, never reclassifies it.
 * Errors propagate; there are no retries or fallback plans.
 */
export function createPairedVoicePlanner(options:PairedVoicePlannerOptions):PreflightPlannerFactory {
  if(options.arm==='ali'&&typeof options.aliTransport!=='function')throw new Error('guarded_ali_transport_required');
  return native=>async(input,signal)=>{
    const now=options.now??(()=>performance.now()),start=now(),transcript=JSON.stringify(input);
    const record:PairedVoicePlanRecord={arm:options.arm,stage:input.memoryResult?'after_memory':'initial',input:JSON.parse(transcript),
      inputHash:createHash('sha256').update(transcript).digest('hex'),transcript,status:'error',decision:null,effectiveDecision:null,plan:null,
      deterministicRecallOverride:false,classificationMs:0,queryPreparationMs:0,totalMs:0};
    const timed=async<T>(phase:'classificationMs'|'queryPreparationMs',run:()=>Promise<T>):Promise<T>=>{
      const began=now();try{return await run();}finally{record[phase]+=now()-began;}
    };
    try {
      signal.throwIfAborted();
      if(options.arm==='deepseek'||input.memoryResult) {
        record.plan=await timed(input.memoryResult?'queryPreparationMs':'classificationMs',()=>native(input,signal));
        record.decision=decisionOf(record.plan);
      } else {
        const response=await timed('classificationMs',()=>options.aliTransport!(buildPreflightAliRequest(input),signal));
        record.receipt=response.receipt;
        if(!Number.isFinite(response.receipt?.costCny)||response.receipt.costCny<0)throw new Error('invalid_metered_receipt');
        signal.throwIfAborted();
        record.decision=parsePreflightAliDecision(response.payload);
        if(record.decision.memory||record.decision.search) {
          record.plan=await timed('queryPreparationMs',()=>native(input,signal,record.decision!));
          if(!same(record.decision,decisionOf(record.plan)))throw new Error('fixed_decision_mismatch');
        } else record.plan={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
      }
      signal.throwIfAborted();
      const explicitRecall=/(?:还?记得|记不记得|记忆里|记忆中|以前.{0,20}(?:说|告诉|提)|之前.{0,20}(?:说|告诉|提)|上次.{0,20}(?:说|告诉|提))/u.test(input.currentRequest)&&/(?:我|我们|我的|咱们)/u.test(input.currentRequest);
      record.deterministicRecallOverride=!input.memoryResult&&!record.decision!.memory&&(explicitRecall||isAssistantProfileQuestion(input.currentRequest));
      record.effectiveDecision={...record.decision!,memory:record.decision!.memory||record.deterministicRecallOverride};
      record.status='ok';return record.plan;
    } catch(error) {
      record.error=error instanceof Error?error.message:String(error);record.plan=null;throw error;
    } finally {record.totalMs=now()-start;options.onPlan(record);}
  };
}
