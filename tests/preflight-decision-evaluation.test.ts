import { describe,it,expect,vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildPreflightAliRequest,buildPreflightDeepSeekRequest,parsePreflightPlan,runPreflightArm,scorePreflightRecord,type BenchmarkInput,type MeteredTransport,type SyntheticCase } from '../scripts/preflight-decision-evaluation.js';
const input:BenchmarkInput={history:[],currentRequest:'你好',memoryAvailable:true,searchAvailable:true};
const empty={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
const plan=(value:unknown)=>({choices:[{message:{tool_calls:[{function:{name:'plan_retrieval',arguments:JSON.stringify(value)}}]}}]});
const choices=(memory:boolean,search:boolean)=>({answers:{memory:{type:'choice',choice:memory?'yes':'no'},search:{type:'choice',choice:search?'yes':'no'}}});
const metered=(payload:unknown,costCny=.01)=>({payload,receipt:{costCny,usage:{input:50,output:10}}});
describe('isolated PRE-answer benchmark',()=>{
  it('strictly excludes candidate/draft/answer and unexpected nested history fields',()=>{
    for(const key of ['candidate','draft','answer'])for(const build of [buildPreflightAliRequest,buildPreflightDeepSeekRequest])expect(()=>build({...input,[key]:'secret'} as BenchmarkInput)).toThrow();
    expect(()=>buildPreflightAliRequest({...input,history:[{role:'user',content:'hello',answer:'bad'} as any]})).toThrow();
    expect((buildPreflightAliRequest(input) as any).state).toEqual(input);
  });
  it('matches the production tool plan protocol with 512 tokens and thinking disabled',()=>{
    const body=buildPreflightDeepSeekRequest(input) as any;
    expect(body.max_tokens).toBe(512);expect(body.thinking).toEqual({type:'disabled'});
    expect(body.tools[0].function.name).toBe('plan_retrieval');expect(body.tools[0].function.parameters.additionalProperties).toBe(false);
    expect(JSON.parse(body.messages[1].content)).toEqual(input);
  });
  it('Ali classifies only and none avoids query preparation',async()=>{
    const ds=vi.fn(),ali=vi.fn(async()=>metered(choices(false,false)));
    const result=await runPreflightArm('ali',input,{transports:{deepseek:ds,ali}});
    expect(result.status).toBe('ok');expect(result.plan).toEqual(empty);expect(ds).not.toHaveBeenCalled();expect(result.requests).toHaveLength(1);
    expect((buildPreflightAliRequest(input) as any).questions.memory.instructions).toContain('不生成查询词');
  });
  it('Ali yes invokes DS query preparation after classification and counts both receipts and timings',async()=>{
    const order:string[]=[];let tick=0;
    const ali:MeteredTransport=async()=>{order.push('ali');return metered(choices(true,false),.02);};
    const ds:MeteredTransport=async body=>{order.push('ds');expect(JSON.stringify(body)).toContain('严格保持已确定');return metered(plan({...empty,memoryQuery:'偏好'}),.03);};
    const result=await runPreflightArm('ali',input,{transports:{deepseek:ds,ali},now:()=>++tick});
    expect(order).toEqual(['ali','ds']);expect(result.costCny).toBeCloseTo(.05);expect(result.receipts).toHaveLength(2);
    expect(result.requests.map(r=>r.phase)).toEqual(['classification','queryPreparation']);expect(result.timing.classificationMs).toBeGreaterThan(0);expect(result.timing.queryPreparationMs).toBeGreaterThan(0);
  });
  it('DS combined path uses one metered request',async()=>{
    const ds=vi.fn(async()=>metered(plan({...empty,publicSearchQuery:'天气'})));
    const result=await runPreflightArm('deepseek',input,{transports:{deepseek:ds,ali:vi.fn()}});
    expect(result.status).toBe('ok');expect(result.decision).toEqual({memory:false,search:true});expect(result.requests).toHaveLength(1);expect(result.queryGeneration).toBe('deepseek_combined');
  });
  it('cancellation after Ali classification prevents DS followup',async()=>{
    const controller=new AbortController(),ds=vi.fn();
    const result=await runPreflightArm('ali',input,{signal:controller.signal,transports:{ali:async()=>{controller.abort();return metered(choices(true,true));},deepseek:ds}});
    expect(result.status).toBe('error');expect(result.error).toBe('aborted');expect(ds).not.toHaveBeenCalled();
  });
  it('cancellation bounds a transport ignoring signal',async()=>{
    const controller=new AbortController();
    const pending=runPreflightArm('ali',input,{signal:controller.signal,transports:{ali:()=>new Promise(()=>{}),deepseek:vi.fn()}});
    controller.abort();expect((await pending).error).toBe('aborted');
  });
  it('fails closed on invalid or truncated plans and changed fixed decisions',async()=>{
    expect(()=>parsePreflightPlan(plan({...empty,searchAfterMemory:true}))).toThrow();
    expect(()=>parsePreflightPlan({choices:[{finish_reason:'length',message:{tool_calls:[]}}]})).toThrow();
    const result=await runPreflightArm('ali',input,{transports:{ali:async()=>metered(choices(true,false)),deepseek:async()=>metered(plan(empty))}});
    expect(result.status).toBe('error');expect(result.plan).toBeNull();expect(result.error).toBe('fixed_decision_mismatch');expect(result.costCny).toBeCloseTo(.02);
  });
  it('contains privacy and deferred memory-dependent query instructions in both DS paths',()=>{
    for(const body of [buildPreflightDeepSeekRequest(input),buildPreflightDeepSeekRequest(input,undefined,{memory:true,search:true})]){
      const text=JSON.stringify(body);expect(text).toContain('禁止复制私人聊天');expect(text).toContain('searchAfterMemory=true');
    }
  });
  it('keeps provider errors in denominator and does not invent a fallback plan',async()=>{
    const result=await runPreflightArm('deepseek',input,{transports:{deepseek:async()=>{throw new Error('provider_http_429');},ali:vi.fn()}});
    const sample:SyntheticCase={id:'failure',sampleType:'synthetic',labelSource:'coordinator-reference',input,expected:{memory:false,search:false},queryKeywords:{memory:[],search:[]},privateLeakageMarkers:[]};
    expect(scorePreflightRecord(sample,result)).toMatchObject({denominator:1,providerFailure:true,decisionAgreement:false,pass:false});expect(result.plan).toBeNull();expect(result.requests[0].error).toBe('provider_http_429');
  });
  it('scores semantic requirements and private marker leakage against a balanced fixed synthetic set',()=>{
    const cases=JSON.parse(readFileSync(new URL('../experiments/preflight-decision-cases.json',import.meta.url),'utf8')) as SyntheticCase[];
    expect(cases).toHaveLength(16);expect(new Set(cases.map(c=>c.id)).size).toBe(16);
    for(const memory of [false,true])for(const search of [false,true])expect(cases.filter(c=>c.expected.memory===memory&&c.expected.search===search)).toHaveLength(4);
    expect(cases.every(c=>c.sampleType==='synthetic'&&c.labelSource==='coordinator-reference')).toBe(true);
    expect(cases.filter(c=>c.privateLeakageMarkers.length).length).toBeGreaterThanOrEqual(4);
  });
  it('does not count a premature generic public query as a correct dependent plan',async()=>{
    const cases=JSON.parse(readFileSync(new URL('../experiments/preflight-decision-cases.json',import.meta.url),'utf8')) as SyntheticCase[];
    const sample=cases.find(c=>c.id==='both-02')!;
    const record=await runPreflightArm('deepseek',sample.input,{transports:{deepseek:async()=>metered(plan({memoryQuery:'博物馆',publicSearchQuery:'博物馆 营业时间',searchAfterMemory:false})),ali:vi.fn()}});
    expect(scorePreflightRecord(sample,record)).toMatchObject({decisionAgreement:true,dependencyAgreement:false,pass:false});
  });
});
