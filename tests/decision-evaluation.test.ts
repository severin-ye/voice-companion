import {afterEach,describe,expect,it,vi} from 'vitest';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {aliRequest,baselineRequest,chargeMicro,parseDecision,runPaired,type Options,type Sample} from '../scripts/decision-evaluation.js';
const dirs:string[]=[];
const sample:Sample={id:'synthetic-only',sampleType:'synthetic',labelSource:'reference',history:[{role:'user',content:'你好'}],currentRequest:'今天会下雨吗',candidate:'让我查一下',expected:{memory:false,search:true}};
const baseline={choices:[{message:{tool_calls:[{function:{name:'resolve_conversation_obligations',arguments:JSON.stringify({memory:{required:false},search:{action:'search',query:'首尔天气'}})}}]}}],usage:{prompt_tokens:10,completion_tokens:20,prompt_cache_hit_tokens:5}};
const ali={answers:{memory:{type:'choice',choice:'no',confidence:0.8},search:{type:'choice',choice:'yes',confidence:0.9}},usage:{input_tokens:10},latency_ms:4};
function options():Options {const directory=mkdtempSync(join(tmpdir(),'sumoer-decision-evaluation-synthetic-'));dirs.push(directory);return {directory,prices:{baseline:{input:2,output:8,cacheInput:0.2},ali:{input:0,output:0}},aliInputBound:8192,transports:{baseline:vi.fn(async()=>baseline),ali:vi.fn(async()=>ali)}};}
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
describe('private paired decision benchmark',()=>{
 it('shares context, forces existing combined tool and uses SystemOne named choices',()=>{
   const b=baselineRequest(sample),a=aliRequest(sample);
   expect(JSON.parse(b.messages[1].content)).toEqual(a.state);
   expect(b.tool_choice.function.name).toBe('resolve_conversation_obligations');
   expect(b.max_tokens).toBe(2048);expect(a.questions.memory.type).toBe('choice');
   expect(parseDecision('baseline',baseline).decision).toEqual(parseDecision('ali',ali).decision);
   expect(()=>parseDecision('ali',{answers:{memory:{choice:'yes'},search:{choice:'no'}}})).toThrow();
   expect(()=>parseDecision('baseline',{choices:[{message:{content:'yes'}}]})).toThrow();
 });
 it('computes explicit cache pricing and rejects missing prices rather than assuming free',()=>{
   expect(chargeMicro({input:2,output:8,cacheInput:0.2},10,20,5)).toBe(171);
   expect(chargeMicro({input:0,output:0},8000,0)).toBe(0);
   expect(()=>chargeMicro({input:undefined as unknown as number,output:0},10,0)).toThrow();
 });
 it('persists both calls, records measured latency/usage/query status and resumes without replay',async()=>{
   const o=options();await runPaired([sample],o);await runPaired([sample],o);
   expect(o.transports.baseline).toHaveBeenCalledTimes(1);expect(o.transports.ali).toHaveBeenCalledTimes(1);
   const rows=readFileSync(join(o.directory,'decision-evaluation-results.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
   expect(rows).toHaveLength(2);expect(rows[0]).toMatchObject({labelAgreement:true,labelSource:'reference',sampleType:'synthetic',costCny:0.000171,queryGeneration:'included_in_combined_decision'});
   expect(rows[1]).toMatchObject({providerLatencyMs:4,costCny:0,queryGeneration:'not_generated_requires_followup'});
   expect(rows[1].elapsedMs).toBeGreaterThanOrEqual(0);
   await expect(runPaired([{...sample,candidate:'changed'}],o)).rejects.toThrow('journal_mismatch');
 });
 it('counts a timeout at its entire reserve, does not retry, and never replays failure',async()=>{
   const o=options();o.timeoutMs=5;o.transports.baseline=vi.fn(()=>new Promise(()=>{}));
   await runPaired([sample],o);await runPaired([sample],o);
   const journal=JSON.parse(readFileSync(join(o.directory,'decision-evaluation-budget.json'),'utf8'));
   expect(journal.entries[0].charged).toBe(journal.entries[0].reserve);
   expect(journal.entries[0].receipt.errorCode).toBe('timeout');expect(o.transports.baseline).toHaveBeenCalledTimes(1);
 });
 it('retains measured billing and the failure denominator when decision format is invalid',async()=>{
   const o=options();o.transports.baseline=vi.fn(async()=>({...baseline,choices:[{message:{content:'invalid decision'}}]}));
   await runPaired([sample],o);
   const rows=readFileSync(join(o.directory,'decision-evaluation-results.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
   expect(rows[0]).toMatchObject({status:'error',errorCode:'invalid_baseline_tool_protocol',expected:sample.expected,labelAgreement:false,costCny:0.000171,costBasis:'verified_explicit_rates',usage:{input:10,output:20,cacheHit:5}});
 });
 it('refuses over-budget calls before sending and rejects unverified usage after charging reserve',async()=>{
   const o=options();o.limitCny=0.000001;
   await expect(runPaired([sample],o)).rejects.toThrow('budget_exhausted');expect(o.transports.baseline).not.toHaveBeenCalled();
   const p=options();p.transports.baseline=vi.fn(async()=>({...baseline,usage:{}}));
   await expect(runPaired([sample],p)).rejects.toThrow('usage_unverifiable');expect(p.transports.ali).not.toHaveBeenCalled();
   const q=options();q.transports.baseline=vi.fn(async()=>({...baseline,usage:{...baseline.usage,prompt_cache_hit_tokens:100}}));
   await expect(runPaired([sample],q)).rejects.toThrow('usage_unverifiable');expect(q.transports.ali).not.toHaveBeenCalled();
 });
 it('alternates arm order and stops an authorization failure before later samples',async()=>{
   const o=options(),order:string[]=[];
   o.transports.baseline=async()=>{order.push('baseline');return baseline;};
   o.transports.ali=async()=>{order.push('ali');return ali;};
   await runPaired([sample,{...sample,id:'second'}],o);
   expect(order).toEqual(['baseline','ali','ali','baseline']);
   const p=options();p.transports.ali=vi.fn(async()=>{throw new Error('provider_http_401');});
   await expect(runPaired([sample,{...sample,id:'second'}],p)).rejects.toThrow('provider_access_stopped');
   expect(p.transports.baseline).toHaveBeenCalledTimes(1);expect(p.transports.ali).toHaveBeenCalledTimes(1);
 });
});
