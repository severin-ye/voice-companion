import { describe,it,expect,vi } from 'vitest';
import { createPairedVoicePlanner, type PairedVoicePlanRecord } from '../scripts/paired-voice-planner.js';
import type { PreflightInput } from '../server/agent/preflight.js';
const input:PreflightInput={history:[{role:'user',content:'以前的对话'}],currentRequest:'你好',memoryAvailable:true,searchAvailable:true};
const empty={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
const ali=(memory:boolean,search:boolean)=>({payload:{answers:{memory:{type:'choice',choice:memory?'yes':'no'},search:{type:'choice',choice:search?'yes':'no'}}},receipt:{costCny:0}});
describe('paired normal voice planner adapter',()=>{
  it('uses exact native planner input in DeepSeek arm',async()=>{
    const records:PairedVoicePlanRecord[]=[],native=vi.fn(async()=>empty),transport=vi.fn();
    const result=await createPairedVoicePlanner({arm:'deepseek',aliTransport:transport,onPlan:r=>records.push(r)})(native)(input,new AbortController().signal);
    expect(result).toBe(empty);expect(native.mock.calls[0]).toEqual([input,expect.any(AbortSignal)]);expect(transport).not.toHaveBeenCalled();
    expect(records[0]).toMatchObject({status:'ok',decision:{memory:false,search:false},input});expect(records[0].inputHash).toHaveLength(64);
  });
  it('requires explicit guarded Ali transport and skips preparation for none',async()=>{
    expect(()=>createPairedVoicePlanner({arm:'ali',onPlan:()=>{}})).toThrow('guarded_ali_transport_required');
    const native=vi.fn(),transport=vi.fn(async()=>ali(false,false));
    expect(await createPairedVoicePlanner({arm:'ali',aliTransport:transport,onPlan:()=>{}})(native)(input,new AbortController().signal)).toEqual(empty);
    expect(native).not.toHaveBeenCalled();expect((transport.mock.calls[0] as any)[0].state).toEqual(input);
  });
  it('fixes decision for preparation and passes actual memory results to native continuation',async()=>{
    const selected={...empty,memoryQuery:'居住地',searchAfterMemory:true},native=vi.fn(async(state:PreflightInput)=>state.memoryResult?{...empty,publicSearchQuery:'首尔天气'}:selected),transport=vi.fn(async()=>ali(true,true));
    const planner=createPairedVoicePlanner({arm:'ali',aliTransport:transport,onPlan:()=>{}})(native),signal=new AbortController().signal;
    expect(await planner(input,signal)).toEqual(selected);expect(native.mock.calls[0]).toEqual([input,signal,{memory:true,search:true}]);
    const next={...input,memoryAvailable:false,memoryResult:{status:'ok' as const,data:[{city:'首尔'}]}};
    expect(await planner(next,signal)).toMatchObject({publicSearchQuery:'首尔天气'});expect(native.mock.calls[1]).toEqual([next,signal]);expect(transport).toHaveBeenCalledTimes(1);
  });
  it('propagates invalid decisions and preparation mismatch without fallback',async()=>{
    const records:PairedVoicePlanRecord[]=[],native=vi.fn(async()=>empty);
    await expect(createPairedVoicePlanner({arm:'ali',aliTransport:async()=>ali(true,false),onPlan:r=>records.push(r)})(native)(input,new AbortController().signal)).rejects.toThrow('fixed_decision_mismatch');
    expect(records[0]).toMatchObject({status:'error',plan:null,error:'fixed_decision_mismatch'});
  });
  it('records the existing deterministic recall override without altering provider plan',async()=>{
    const records:PairedVoicePlanRecord[]=[];
    await createPairedVoicePlanner({arm:'deepseek',onPlan:r=>records.push(r)})(async()=>empty)({...input,currentRequest:'你还记得我说过的事吗'},new AbortController().signal);
    expect(records[0]).toMatchObject({decision:{memory:false,search:false},effectiveDecision:{memory:true,search:false},deterministicRecallOverride:true});
  });
});
