import { describe, it, expect, vi, afterEach } from 'vitest';
import { GrowthResponseScope, consumeGrowthRecords } from '../server/growth/response-scope.js';
import type { GrowthRecord } from '../server/growth/store.js';
const record = (id='g'): GrowthRecord => ({id,sequence:1,createdAt:'now',roots:['r'],active:true,idempotencyKey:id,kind:'direct',content:'shared',assessment:{},sources:[{turnId:1,sessionId:'s',role:'user',content:'original',version:'v1',rootId:'r',delivery:'text'}]});
afterEach(()=>vi.useRealTimers());
describe('in-flight consumed growth source lease',()=>{
 it('does not cancel a response without consumed growth',()=>{
  const invalid=vi.fn();const scope=new GrowthResponseScope(invalid);
  expect(scope.check()).toBe(true);expect(invalid).not.toHaveBeenCalled();scope.dispose();
 });
 it('invalidates only the consumed record and cancels once',()=>{
  vi.useFakeTimers();const invalid=vi.fn();let current:GrowthRecord|undefined=record();
  const scope=new GrowthResponseScope(invalid);scope.run(()=>consumeGrowthRecords([current!],()=>current));
  expect(vi.getTimerCount()).toBe(1);current={...current!,sources:[{...current!.sources[0],version:'v2'}]};
  vi.advanceTimersByTime(100);expect(invalid).toHaveBeenCalledTimes(1);expect(scope.check()).toBe(false);expect(vi.getTimerCount()).toBe(0);scope.dispose();
 });
 it('fails closed on deletion, unknown read, and successor; disposes pending playback watcher',()=>{
  vi.useFakeTimers();for(const read of [()=>undefined,()=>{throw Error('unavailable')},()=>({...record(),sequence:2})]){
   const invalid=vi.fn();const scope=new GrowthResponseScope(invalid);scope.run(()=>consumeGrowthRecords([record()],read));expect(invalid).toHaveBeenCalledTimes(1);scope.dispose();
  }
  const scope=new GrowthResponseScope(vi.fn());scope.run(()=>consumeGrowthRecords([record()],()=>record()));scope.dispose();expect(vi.getTimerCount()).toBe(0);
 });
 it('keeps simultaneous response consumption isolated',async()=>{
  const a=record('a'),b=record('b');let currentA:GrowthRecord|undefined=a;
  const invalidA=vi.fn(),invalidB=vi.fn();const sa=new GrowthResponseScope(invalidA),sb=new GrowthResponseScope(invalidB);
  await Promise.all([sa.run(async()=>{await Promise.resolve();consumeGrowthRecords([a],()=>currentA)}),sb.run(async()=>{await Promise.resolve();consumeGrowthRecords([b],()=>b)})]);
  currentA=undefined;expect(sa.check()).toBe(false);expect(sb.check()).toBe(true);expect(invalidB).not.toHaveBeenCalled();sa.dispose();sb.dispose();
 });
});

import { runChatTurn } from '../server/chat-turn.js';
it('aborts old text stream and prevents completion/commit when its consumed source changes',async()=>{
 let current:GrowthRecord|undefined=record();const events:any[]=[];const appendTurn=vi.fn();let upstreamSignal:AbortSignal|undefined;
 const dependencies={
  recall:async()=>({facts:[],preferences:[]}),buildSystem:()=>{consumeGrowthRecords([current!],()=>current);return 'system';},
  listHistory:()=>[],appendTurn,queueExplicitMemory:()=>{},saveLatency:()=>{},
  openStream:async(input:any)=>{upstreamSignal=input.signal;return {provider:'deepseek' as const,metadata:{sources:[]},deltas:(async function*(){yield '旧来源回答。';current=undefined;yield '这部分必须取消。';})()};},
 };
 await expect(runChatTurn({sessionId:'s',responseId:'r',text:'聊聊',provider:'auto',sleepMode:false,contextRounds:2},dependencies,event=>events.push(event))).rejects.toMatchObject({name:'AbortError'});
 expect(upstreamSignal?.aborted).toBe(true);expect(appendTurn).not.toHaveBeenCalled();expect(events.some(event=>event.type==='done')).toBe(false);expect(events.filter(event=>event.type==='error')).toHaveLength(1);
});
