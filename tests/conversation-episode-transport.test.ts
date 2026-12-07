import {expect,it,vi} from 'vitest';
import {createEpisodeTransport} from '../scripts/conversation-episode-transport.js';
import type {BenchmarkCase,Transport} from '../scripts/conversation-quality-benchmark.js';
const fixture:BenchmarkCase={id:'episode',category:'target-correction',split:'test',family:'closed-loop',provenance:'synthetic-structure-only',history:[],currentRequest:'第三轮。',context:{episodeUserTurns:['第一轮。','第二轮。'],memoryWriteReceiptByTurn:[null,{status:'existing'},null]},assertions:[],rubric:[]};
it('feeds actual preceding replies into the next turn and keeps per-turn receipts out of provenance',async()=>{
 const seen:BenchmarkCase[]=[],persisted:number[]=[];
 const base:Transport=async input=>{seen.push(structuredClone(input));return {text:`回答${seen.length}。`,timing:{playbackEvidence:'none'},trace:{marker:seen.length}};};
 const result=await createEpisodeTransport(base,(_id,turn)=>persisted.push(turn.index))(fixture,{signal:new AbortController().signal});
 expect(seen).toHaveLength(3);expect(seen.map(c=>c.currentRequest)).toEqual(['第一轮。','第二轮。','第三轮。']);
 expect(seen[2].history).toEqual([{role:'user',content:'第一轮。'},{role:'assistant',content:'回答1。'},{role:'user',content:'第二轮。'},{role:'assistant',content:'回答2。'}]);
 expect(seen[1].context.memoryWriteReceipt).toEqual({status:'existing'});expect(seen[2].context.memoryWriteReceipt).toBeNull();
 expect(seen[0].context.episodeUserTurns).toBeUndefined();expect(seen[0].context.memoryWriteReceiptByTurn).toBeUndefined();
 expect(persisted).toEqual([1,2,3]);expect(result.text).toBe('回答1。\n\n回答2。\n\n回答3。');
 expect(result.timing).toEqual({playbackEvidence:'none'});expect((result.trace as any).turns).toHaveLength(3);
 expect(new Set(seen.map(c=>c.id)).size).toBe(3);
});
it('rejects invalid multi-turn inputs before dispatching any call',async()=>{
 const base=vi.fn(async()=>({text:'不应调用'}));
 await expect(createEpisodeTransport(base)({...fixture,context:{episodeUserTurns:['',42]}},{signal:new AbortController().signal})).rejects.toThrow();
 expect(base).not.toHaveBeenCalled();
});
it('carries only authoritative fixture saved contents into later synthetic recalls',async()=>{
 const observed:unknown[]=[];
 const base:Transport=async input=>{observed.push(input.context.recallFacts);return {text:'助手自称还保存了未核实的其他内容。'};};
 await createEpisodeTransport(base)({...fixture,context:{episodeUserTurns:['先说。','再问。'],memoryWriteReceiptByTurn:[{status:'written',written:1,savedContents:['夹具确认的内容']},null,null]}},{signal:new AbortController().signal});
 expect(observed[0]).toBeUndefined();expect(observed[1]).toEqual(['夹具确认的内容']);expect(observed[2]).toEqual(['夹具确认的内容']);
});
it('keeps completed evidence but never starts the next turn after cancellation',async()=>{
 const controller=new AbortController(),seen=vi.fn();let calls=0;
 const base:Transport=async()=>{calls++;controller.abort();return {text:'迟到回答'};};
 await expect(createEpisodeTransport(base,seen)(fixture,{signal:controller.signal})).rejects.toThrow();
 expect(calls).toBe(1);expect(seen).not.toHaveBeenCalled();
});
it('retains the latest actual fixture operation state without promoting an assistant success claim',async()=>{
 const states:unknown[]=[];
 const failed={status:'failed',written:0,existing:0,rejected:0,failed:1,cardIds:[],reasons:['fixture failure']};
 const base:Transport=async input=>{states.push(input.context.lastMemoryWriteReceipt);return{text:'我说已经保存了。'};};
 await createEpisodeTransport(base)({...fixture,context:{episodeUserTurns:['第一轮。','第二轮。'],memoryWriteReceiptByTurn:[failed,null,null]}},{signal:new AbortController().signal});
 expect(states).toEqual([undefined,failed,failed]);
});
