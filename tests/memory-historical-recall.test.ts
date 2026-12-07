import{describe,it,expect}from'vitest';import{queryMemories,memoryQueryWorlds}from'../server/memory/query.js';import{deriveRecord,type MemoryRecord}from'../server/memory/evidence.js';
const at='2026-01-01T00:00:00Z',now=Date.parse('2026-10-21T00:00:00Z');
function record(extra:Record<string,unknown>={}){const text='用户当时请求逐章讲解书稿，先讲第六章。';return deriveRecord('old',text,'interaction',{subject:'user',world:'real',category:'plan',priority:'P3',evidenceStatus:'direct',status:'current',lifecycle:'session',sessionId:'old-session',validFrom:at,commitmentState:'requested',progress:'unknown',sources:[{turnId:1,sessionId:'old-session',role:'user',quote:'我们按章节一章一章地讲，现在先讲第六章。',original:'我们按章节一章一章地讲，现在先讲第六章。',sourceVersion:1,at}],...extra})}
const query=(r:MemoryRecord,text='以前我让你怎么讲书稿？')=>queryMemories(undefined,text,8,undefined,{old:r},{now,sessionId:'current-session'});
describe('historical session memory recall',()=>{
 it('明确回顾时能查回有证据的旧会话请求，保留来源与未知执行状态',async()=>{const r=await query(record());expect(r.sources).toHaveLength(1);expect(r.sources[0].allowedUse).toContain('历史');expect(r.sources[0].historical).toBe(true);expect(r.sources[0].memory).toContain('不代表当前状态');expect(r.sources[0].turnSources?.[0].sessionId).toBe('old-session');expect(r.sources[0].progress).toBe('unknown');});
 it('普通当前请求不能带回旧会话状态或安排',async()=>{const r=await query(record(),'现在怎么讲书稿？');expect(r.sources).toEqual([]);expect(r.review).toEqual([])});
 it.each(['candidate','superseded','retracted'])('回顾也不能将%s变成事实',async(status)=>{expect((await query(record({status}))).sources).toEqual([])});
 it.each([{evidenceStatus:'inferred'},{sources:[]},{validFrom:'2027-01-01T00:00:00Z'}])('不放宽未核验、无来源或未来时间：%j',async(extra)=>{expect((await query(record(extra))).sources).toEqual([])});
});

it('recognizes explicit remembering as history',async()=>{expect((await query(record(),'还记得我让你怎么讲书稿吗？')).sources).toHaveLength(1)});
it('admits an expanded-only semantic match before applying ranking penalty',async()=>{
 const text='用户就读海城大学。';const r=deriveRecord('school',text,'fact',{subject:'user',world:'real',category:'stable_fact',priority:'P2',evidenceStatus:'direct',status:'current',lifecycle:'durable',sources:[{turnId:2,sessionId:'s',role:'user',quote:'我就读海城大学。',original:'我就读海城大学。',sourceVersion:1,at}]});
 let call=0;const backend={search:async()=>({results:call++===1?[{id:r.id,memory:r.memory,score:.9}]:[]})};
 const result=await queryMemories(backend,'我的母校是哪所？',8,undefined,{[r.id]:r},{now});expect(result.sources).toHaveLength(1);
});

it('keeps genuine hypothetical identity separate from forgetting a real detail',()=>{
 expect(memoryQueryWorlds('假如我忘了，你记得我的学校吗')).toEqual(['real']);
 expect(memoryQueryWorlds('假设我是海城大学学生，你记得我的学校吗')).toEqual(['hypothetical']);
});
it('rejects weak expanded-only semantic matches',async()=>{
 const r=record({lifecycle:'durable'});const backend={search:async()=>({results:[{id:r.id,memory:r.memory,score:.3}]})};
 expect((await queryMemories(backend,'运动方式',8,undefined,{[r.id]:r},{now})).sources).toEqual([]);
});
