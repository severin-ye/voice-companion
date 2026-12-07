import {describe,it,expect} from 'vitest';
import {assessMemoryAdmission} from '../server/memory/admission.js';
import {sameMemoryProposition,compareMemoryPropositions,institutionSourceProjection} from '../server/memory/proposition.js';
import {deriveRecord} from '../server/memory/evidence.js';
import {queryMemories} from '../server/memory/query.js';
const assess=(memory:string,evidence:string[],contextTurns:any[]=[])=>assessMemoryAdmission({memory,evidence,semantics:{subject:'user'}},contextTurns);
const source=(original:string)=>({turnId:8,sessionId:'synthetic',sourceVersion:1,role:'user',original,quote:original});
const item=(memory:string,original='我的大学是海岬大学。',extra:Record<string,unknown>={})=>({memory,metadata:{sources:[source(original)],...extra}});
describe('final semantic boundaries',()=>{
 it('keeps voice discomfort as expression preference without requiring the word forever',()=>{
  expect(assess('用户不喜欢助手说话突然激动，觉得很吓人。',['你说话怎么突然激动，好吓人。'])).toMatchObject({allow:true,retention:'durable'});
  expect(assess('用户喜欢较大音量。',['你声音太小了。'])).toMatchObject({allow:false,retention:'session'});
 });
 it('keeps technical feedback and feature-change claims session scoped',()=>{
  for(const [memory,quote] of [['用户表示已经给助手添加查看日期的功能。','我已经给你添加查看日期的功能。'],['用户确认播放标记符合先前设计。','这个符合我之前的设计。'],['用户网页版能使用搜索，但安装版不行。','我的网页版能搜索，但是安装版不行。']])
   expect(assess(memory,[quote])).toMatchObject({allow:false,retention:'session'});
 });
 it('does not infer an enduring study interest from course questions or unrelated context',()=>{
  expect(assess('用户询问课程考试如何考。',['这门课考试怎么考？'],[{role:'user',content:'我在海岬大学读本科。'}])).toMatchObject({allow:false,retention:'session'});
  expect(assess('用户喜欢优化理论。',['优化理论是什么？'],[{role:'assistant',content:'你喜欢优化理论。'}]).allow).toBe(false);
  expect(assess('用户最近一直担心课程考试。',['我最近一直担心课程考试。'])).toMatchObject({allow:true,retention:'active'});
 });
 it('uses source-linked first-person preference context, never an assistant-invented opinion',()=>{
  const q='这种花有什么好看的。';
  expect(assess('用户不喜欢这种花的外观。',[q],[{role:'user',content:'我不喜欢这种花。'},{role:'user',content:q}])).toMatchObject({allow:true,retention:'durable'});
  expect(assess('用户不喜欢这种花的外观。',[q],[{role:'assistant',content:'你不喜欢这种花。'},{role:'user',content:q}]).allow).toBe(false);
 });
 it('normalizes bounded own-university paraphrases',()=>expect(sameMemoryProposition(item('用户说自己的大学是海岬大学。'),item('用户就读于海岬大学。'))).toBe(true));
 it('separates shared source institution core from an unproven country/name prefix',()=>{
  expect(compareMemoryPropositions(item('用户的大学是海岬大学。'),item('用户的大学是北方国海岬大学。'))).toMatchObject({relation:'shared_core',unsupportedSide:'right'});
  expect(sameMemoryProposition(item('用户的大学是海岬大学。'),item('用户的大学是北方国海岬大学。'))).toBe(false);
  expect(compareMemoryPropositions(item('用户的大学是海岬大学。'),item('用户的大学是2号海岬大学。')).relation).toBe('distinct');
  expect(compareMemoryPropositions(item('用户的大学是北方国海岬大学。'),item('用户的大学是南方国海岬大学。'))).toMatchObject({relation:'distinct'});
 });
 it('requires exact explicit institutional source content, not merely a shared turn',()=>{
  expect(compareMemoryPropositions(item('用户的大学是海岬大学。','我喜欢陶艺。'),item('用户的大学是北方国海岬大学。','我喜欢陶艺。')).relation).toBe('distinct');
  expect(compareMemoryPropositions(item('用户的大学是海岬大学。'),item('用户的大学是北方国海岬大学。','我的大学是另一所大学。')).relation).toBe('distinct');
 });
 it('offers a repair hint only for a fully explicit complete user institution source',()=>{
  expect(institutionSourceProjection(item('用户的大学是北方国海岬大学。'))).toEqual({memory:'用户的大学是海岬大学。',institution:'海岬大学',unsupportedQualifier:'北方国'});
  expect(institutionSourceProjection(item('用户的大学是北方国海岬大学。','我的大学是北方国海岬大学。'))).toBeUndefined();
  expect(institutionSourceProjection(item('用户的大学是北方国海岬大学，喜欢陶艺。'))).toBeUndefined();
  expect(institutionSourceProjection(item('用户的大学是北方国海岬大学。',undefined,{world:'fictional'}))).toBeUndefined();
 });
 it('suppresses only unsupported duplicate recall while preserving stored originals',async()=>{
  const records=['用户的大学是北方国海岬大学。','用户说自己的大学是海岬大学。'].map((memory,i)=>deriveRecord(String(i),memory,'fact',{
   subject:'user',world:'real',category:'stable_fact',lifecycle:'durable',status:'current',evidenceStatus:'direct',source:'conversation',sources:[{...source('我的大学是海岬大学，我喜欢陶艺。'),at:'2026-10-30T00:00:00Z'}]}));
  const authority=Object.fromEntries(records.map(r=>[r.id,r]));const before=JSON.stringify(authority);
  const backend={search:async()=>({results:records.map((r,i)=>({id:r.id,memory:r.memory,score:.99-i*.01}))})};
  const result=await queryMemories(backend,'我的大学',8,undefined,authority,{now:Date.parse('2026-10-31T00:00:00Z')});
  expect(result.sources.map(s=>s.id)).toEqual(['1']);expect(JSON.stringify(authority)).toBe(before);
 });
 it('retains multi-fact, plan, progress, manual validity and negation boundaries',()=>{
  for(const memory of ['用户的大学不是海岬大学。','用户计划就读海岬大学。','用户的大学是海岬大学，喜欢陶艺。'])expect(sameMemoryProposition(item('用户的大学是海岬大学。'),item(memory))).toBe(false);
  for(const extra of [{source:'manual'},{userMaintained:true},{progress:'completed'},{validFrom:'2026-01-01',source:'manual'},{eventId:'different'},{world:'fictional'}])expect(compareMemoryPropositions(item('用户的大学是海岬大学。'),item('用户的大学是北方国海岬大学。',undefined,extra)).relation).toBe('distinct');
 });
});
