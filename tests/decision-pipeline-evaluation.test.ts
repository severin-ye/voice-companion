import {describe,it,expect,vi,afterEach} from 'vitest';
import {z} from 'zod';
import {runPipelineArm,faithfulDeepseekBody,type PipelineOptions,type MeteredResponse,type PhaseRecord} from '../scripts/decision-pipeline-evaluation.js';
import type {ChatInput} from '../server/chat.js';
const receipt={costCny:0.01,basis:'verified' as const,usage:{input:10,output:2}};
const response=(message:unknown):MeteredResponse=>({payload:{choices:[{message,finish_reason:'stop'}]},receipt});
const tool=(name:string,args:unknown)=>({tool_calls:[{id:'test-'+name,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
const input=():ChatInput=>({requested:'deepseek',env:{DEEPSEEK_API_KEY:'mock-key'},system:'测试',user:'有什么最新的公开消息？',history:[{role:'user',content:'你好'}],webSearch:true,agent:{queryMemory:vi.fn(async()=>({status:'ok' as const,data:[]}))}});
const ali=(memory='no',search='no'):MeteredResponse=>({payload:{answers:{memory:{type:'choice',choice:memory},search:{type:'choice',choice:search}},usage:{input_tokens:12}},receipt:{costCny:0,basis:'verified',usage:{input:12}}});
function options(deepseek:PipelineOptions['deepseek'],decision:MeteredResponse=ali()):PipelineOptions {
 return {readOnlyMemoryReceipt:{costCny:0,basis:'verified'},deepseek,ali:vi.fn(async()=>decision),withToolAccounting:async(run,report)=>{
   vi.stubGlobal('fetch',vi.fn(async()=>{const startedAt=new Date().toISOString();report({phase:'tool.search',startedAt,elapsedMs:1,status:'ok',receipt:{costCny:0.02,basis:'verified'}});return new Response(JSON.stringify({results:[{title:'新闻',url:'https://example.com/news',content:'公开消息'}]}),{headers:{'content-type':'application/json'}});}));
   return run();
 }};
}
afterEach(()=>vi.unstubAllGlobals());
describe('isolated full agent-loop pipeline evaluation',()=>{
 it('preserves faithful DeepSeek body and forced obligation protocol',()=>{
  const body=faithfulDeepseekBody([],[{type:'function',function:{name:'resolve_search_obligation',description:'',parameters:z.toJSONSchema(z.object({}))}}]);
  expect(body).toMatchObject({model:'deepseek-flash',max_tokens:2048,thinking:{type:'disabled'},tool_choice:{type:'function',function:{name:'resolve_search_obligation'}}});
 });
 it('all-false Ali uses no generator, captures unpublished candidate and preserves final answer',async()=>{
  const deepseek=vi.fn(async()=>response({content:'候选回答'}));const o=options(deepseek);
  const result=await runPipelineArm(input(),'ali',o);
  expect(result.status).toBe('ok');expect(result.result?.text).toBe('候选回答');
  expect(deepseek).toHaveBeenCalledTimes(1);expect(result.calls['query-generation']).toBeUndefined();
  expect(result.decisions[0]).toMatchObject({state:{candidate:'候选回答'},decision:{memory:false,search:false},source:'ali'});
  expect(result.cost.cny).toBe(0.01);expect(input().agent?.queryMemory).not.toHaveBeenCalled();
 });
 it('forces selected query only, executes real capabilities search and counts all paid phases',async()=>{
  const deepseek=vi.fn(async(body:Record<string,unknown>,_signal:AbortSignal,phase:string)=>phase==='query-generation'?response(tool('generate_selected_queries',{search:'公开新闻'})):response({content:'公开回答'}));
  const o=options(deepseek,ali('no','yes'));const result=await runPipelineArm(input(),'ali',o);
  expect(result.status).toBe('ok');expect(result.calls).toMatchObject({answer:2,'ali-decision':1,'query-generation':1,'tool.search':1});
  expect(result.result?.webSearchUsage?.toolUsage).toBe(1);expect(result.cost.cny).toBeCloseTo(0.05);
  const generator=deepseek.mock.calls.find(c=>c[2]==='query-generation')![0] as any;
  expect(generator.tools[0].function.parameters.properties).toHaveProperty('search');
  expect(generator.tools[0].function.parameters.properties).not.toHaveProperty('action');
  expect(generator.tools[0].function.parameters.properties).not.toHaveProperty('memory');
 });
 it('invalid Ali records its own charge plus baseline fallback without retry',async()=>{
  const deepseek=vi.fn(async(_body:Record<string,unknown>,_signal:AbortSignal,phase:string)=>phase==='baseline-decision'?response(tool('resolve_conversation_obligations',{memory:{required:false},search:{action:'answer'}})):response({content:'候选'}));
  const o=options(deepseek,{payload:{answers:{}},receipt:{costCny:0.03,basis:'verified'}});
  const result=await runPipelineArm(input(),'ali',o);
  expect(result.status).toBe('ok');expect(result.fallbacks).toHaveLength(1);expect(result.calls['ali-decision']).toBe(1);expect(result.calls['baseline-decision']).toBe(1);expect(result.cost.cny).toBeCloseTo(0.05);
 });
 it('rejects generator rejudgment and keeps the charged failed phase',async()=>{
  const deepseek=vi.fn(async(_body:Record<string,unknown>,_signal:AbortSignal,phase:string)=>phase==='query-generation'?response(tool('generate_selected_queries',{search:'公开新闻',action:'answer'})):response({content:'候选'}));
  const result=await runPipelineArm(input(),'ali',options(deepseek,ali('no','yes')));
  expect(result.status).toBe('error');expect(result.calls['tool.search']).toBeUndefined();expect(result.cost.cny).toBe(0.02);
 });
 it('deterministic explicit recall bypass stays intact and search is rechecked independently',async()=>{
  const i=input();i.user='还记得我以前说的学校吗';
  const deepseek=vi.fn(async()=>response({content:'待核回答'}));const o=options(deepseek);
  const result=await runPipelineArm(i,'ali',o);
  expect(i.agent?.queryMemory).toHaveBeenCalledTimes(1);expect(result.calls.memory).toBe(1);
  expect(result.decisions.map(d=>d.name)).toEqual(['resolve_search_obligation']);
  expect((o.ali as any).mock.calls[0][0].questions).not.toHaveProperty('memory');
 });
 it('unknown cost never becomes an apparent free successful comparison',async()=>{
  const o=options(vi.fn(async()=>({payload:{choices:[{message:{content:'候选'}}]}})));
  const result=await runPipelineArm(input(),'ali',o);
  expect(result.status).toBe('unverified-cost');expect(result.cost.cny).toBeNull();expect(result.cost.complete).toBe(false);
 });
 it('requires tool metering before any paid operation',async()=>{
  const call=vi.fn();await expect(runPipelineArm(input(),'ali',{deepseek:call,ali:call})).rejects.toThrow('tool_accounting_wrapper_required');expect(call).not.toHaveBeenCalled();
 });
});
