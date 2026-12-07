import {describe,it,expect}from'vitest';
import{queryMemories,memoryQueryWorlds}from'../server/memory/query.js';
import{deriveRecord}from'../server/memory/evidence.js';
import{SumoerMemory}from'../server/memory.js';
import{isAssistantProfileQuestion,isUserProfileQuestion,resolveProfileMemoryQuery}from'../shared/memory-query-intent.js';

const record=(id:string,text:string,metadata:Record<string,unknown>={})=>deriveRecord(id,`## 合成资料\n\n${text}`,'fact',{world:'fictional',subject:'story_character',category:'story',lifecycle:'durable',priority:'P2',sources:[{role:'user',turnId:1,sessionId:'anonymous',sourceVersion:1,quote:text,original:text,at:'2026-10-20T00:00:00Z'}],...metadata});
describe('profile query intent and authority fallback',()=>{
 it.each(['你是哪里人？','你来自哪里？','语音陪伴助手的出身设定是什么？','你的家乡在哪里？','说说你的身世'])('role query scope: %s',query=>{expect(isAssistantProfileQuestion(query)).toBe(true);expect(memoryQueryWorlds(query)).toEqual(['fictional']);});
 it('keeps user and mixed subjects, without hijacking external questions',()=>{
  expect(memoryQueryWorlds('你记得我是哪里人吗？')).toEqual(['real']);
  expect(isUserProfileQuestion('我的家乡在哪里？')).toBe(true);
  expect(memoryQueryWorlds('你的家乡和我的家乡分别在哪里？')).toEqual(['real','fictional']);
  expect(isAssistantProfileQuestion('你知道杭州的起源吗？')).toBe(false);
  expect(resolveProfileMemoryQuery('你的家乡在哪里？','我的家乡')).toBe('你的家乡在哪里？');
  expect(resolveProfileMemoryQuery('你的家乡和我的家乡分别在哪里？','我的家乡')).toBe('你的家乡和我的家乡分别在哪里？');
  for(const task of ['把“你的家乡在哪里”翻译成英文','要是你的家乡在海边，你会怎么描写日出','如果你的家乡在海边呢'])expect(isAssistantProfileQuestion(task)).toBe(false);
 });
 it.each(['你的家乡在哪里？','你老家在哪？','你是哪里人？'])('retrieves confirmed role origin without vector results: %s',async query=>{
  const home=record('role-home','语音陪伴助手的出身设定采用早期版本“海城”。');
  const unrelated=record('role-other','故事角色莲儿的故乡是松城。');
  const real=record('user-home','用户的家乡是林城。',{world:'real',subject:'user',category:'stable_fact'});
  const result=await queryMemories(undefined,query,8,undefined,Object.fromEntries([home,unrelated,real].map(r=>[r.id,r])),{world:'fictional'});
  expect(result.sources.map(s=>s.id)).toEqual(['role-home']);expect(result.sources[0].world).toBe('fictional');
 });
 it('does not turn candidates or a user birthplace into a confirmed hometown',async()=>{
  const candidate=record('candidate','语音陪伴助手的故乡是海城。',{status:'candidate',evidenceStatus:'conflicted'});
  const birth=record('birth','用户出生地是云城。',{world:'real',subject:'user',category:'stable_fact'});
  const ancestry=record('ancestry','用户的祖籍是松城。',{world:'real',subject:'user',category:'stable_fact'});
  expect((await queryMemories(undefined,'你的家乡在哪里？',8,undefined,{candidate},{world:'fictional'})).sources).toEqual([]);
  expect((await queryMemories(undefined,'我的家乡在哪里？',8,undefined,{birth,ancestry},{world:'real'})).sources).toEqual([]);
 });
 it('a mixed question retrieves both actual owners without another story character',async()=>{
  const rows=[record('self','语音陪伴助手的出身设定采用海城。'),record('user','用户的家乡是林城。',{world:'real',subject:'user',category:'stable_fact'}),record('other','故事角色莲儿的故乡是松城。')];
  const ledger={schemaVersion:2,records:Object.fromEntries(rows.map(r=>[r.id,r])),versions:{},migratedIds:[]};
  const service=new SumoerMemory({getState:(key:string)=>key==='sumoer.memory-ledger.v2'?JSON.stringify(ledger):undefined}as any,'unused',{});
  const result=await service.queryMemory('我的家乡和你的家乡分别在哪里？');
  expect(new Set(result.sources.map(s=>s.id))).toEqual(new Set(['user','self']));
 });
});
