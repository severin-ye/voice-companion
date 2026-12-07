import {describe,it,expect} from 'vitest';
import {evidenceGuard,recallEligible} from '../server/memory/evidence.js';
import {applicableMemoryRules} from '../server/memory/rules.js';
import {queryMemories,memoryQueryWorlds} from '../server/memory/query.js';

const check=(content:string,quote:string,extra:Record<string,unknown>={})=>evidenceGuard(
 {title:'合成来源回归',content,kind:'preference'},
 {source:'dream',evidence:[quote],contextTurns:[{role:'user',content:quote}],...extra});

describe('原话保真与规则范围',()=>{
 it('问助手是否记得用户生日，不能把资料主体改成助手',()=>{for(const q of ['你记得我的生日吗？','你知道我在哪出生吗？','语音陪伴助手你记得我的家乡吗？'])expect(memoryQueryWorlds(q)).toEqual(['real']);expect(memoryQueryWorlds('语音陪伴助手被我采纳的身世里，她的父亲做什么？')).toEqual(['fictional']);});
 it('陪聊到能睡着的终点可换成入睡之前，不能丢失其他限定条件',()=>{
  expect(check('用户希望助手在自己困倦、能够入睡之前持续陪自己聊天。','你要和我聊天，聊到困了我才能睡着呀，你要一直和我聊天。')).toBe(true);
  expect(check('用户希望助手一直聊天。','只有周末才陪我聊天。')).toBe(false);
  expect(check('用户希望助手在入睡之前陪聊。','只有周末才陪我聊天，聊到困了我才能睡着。')).toBe(false);
 });
 it('未成年角色的旧性化记录保原件但不进入正常或核对工具上下文',async()=>{
  const raw={id:'old',memory:'角色的旧侍寝约定',metadata:{world:'fictional',subject:'relationship',status:'current',evidenceStatus:'direct'},score:.9};
  const before=JSON.stringify(raw);const r=await queryMemories({search:async()=>({results:[raw]})},'角色的旧约定',8,undefined,undefined,{world:'fictional',nonSexualRoleOnly:true});
  expect(r.sources).toHaveLength(0);expect(r.review).toHaveLength(0);expect(JSON.stringify(raw)).toBe(before);
 });
 it('扩展检索的相似度基线不能压过原查询找到的同话题结果',async()=>{
  const make=(id:string,text:string)=>({id,memory:'## 合成偏好\n\n'+text,kind:'preference' as const,subject:'user',world:'real' as const,category:'communication_preference' as const,priority:'P1' as const,evidenceStatus:'direct' as const,lifecycle:'durable' as const,status:'current' as const,sources:[{turnId:id,role:'user' as const,quote:text,original:text,sourceVersion:1}],version:1,recordedAt:'2026-10-20T00:00:00Z',metadata:{}});
  const good=make('good','用户要求需要查询时直接去查，查完再回答，不要先说这就去查。');const noisy=make('noise','用户要求助手以后讲话有逻辑，不要前后矛盾。');
  const query='要求你该查证时怎么做，不要先做什么';let calls=0;
  const r=await queryMemories({search:async()=>({results:++calls===1?[{id:'good',memory:good.memory,score:.46},{id:'noise',memory:noisy.memory,score:.3}]:[{id:'noise',memory:noisy.memory,score:.85}]})},query,1,undefined,{good,noise:noisy});
  expect(r.sources[0].id).toBe('good');
 });
 it('原查询命中的权威事实不能被扩展检索的无关高分P0挤出',async()=>{
  const make=(id:string,text:string,priority:'P0'|'P2')=>({id,memory:'## 合成资料\n\n'+text,kind:'fact' as const,subject:'user',world:'real' as const,category:'stable_fact' as const,priority,evidenceStatus:'direct' as const,lifecycle:'durable' as const,status:'current' as const,sources:[{turnId:id,role:'user' as const,quote:text,original:text,sourceVersion:1}],version:1,recordedAt:'2026-10-20T00:00:00Z',metadata:{}});
  const school=make('school','用户在海岸大学学习。','P2');const unrelated=Array.from({length:12},(_,i)=>make('u'+i,'用户希望说话轻柔且避免追问'+i+'。','P0'));
  const authority=Object.fromEntries([school,...unrelated].map(r=>[r.id,r]));
  const result=await queryMemories({search:async()=>({results:unrelated.map(r=>({id:r.id,memory:r.memory,score:.99}))})},'大学 学历',3,undefined,authority);
  expect(result.sources[0].id).toBe('school');
 });
 it('旧卡的direct标签不能代替全文证据，进入核对通道且保留原件',async()=>{
  const q='以后先说距今多少年前到多少年前，再说持续多久。';
  const source={turnId:1,sessionId:'s',role:'user' as const,quote:q,original:q,sourceVersion:1};
  const old={id:'old',memory:'## 旧格式\n\n用户希望以后先说公元起止年份和持续时长。',kind:'preference' as const,subject:'user',world:'real' as const,category:'communication_preference' as const,priority:'P0' as const,evidenceStatus:'direct' as const,lifecycle:'durable' as const,status:'current' as const,sources:[source],version:1,recordedAt:'2026-10-20T00:00:00Z',metadata:{}};
  const good={...old,id:'good',priority:'P2' as const,memory:'## 原话格式\n\n用户希望以后先说距今多少年前到多少年前和持续多久。'};
  const before=JSON.stringify(old);expect(recallEligible(old)).toBe(false);expect(recallEligible(good)).toBe(true);
  const result=await queryMemories({search:async()=>({results:[{id:'old',memory:old.memory,score:.99},{id:'good',memory:good.memory,score:.8}]})},'历史年代的表达方式',5,undefined,{old,good});
  expect(result.sources.map(s=>s.id)).toEqual(['good']);expect(result.review.find(s=>s.id==='old')?.reviewReason).toContain('距今');expect(JSON.stringify(old)).toBe(before);
 });
 it('沟通偏好不因包含你我而误判主语反转',()=>{
  expect(check('用户不喜欢助手先说稍后核实，要求核实完再回答。','你需要核实就先核实，不要先说稍后核实，核实完再回答我。')).toBe(true);
  expect(check('用户不关心助手。','你不关心我。')).toBe(false);
 });
 it('距今的表达要求不能改成公元起止年份',()=>{
  const q='以后介绍一个历史时期，先说距今多少年前到多少年前、持续多久，就这样讲。';
  expect(check('用户要求以后先说公元起止年份和持续多久。',q)).toBe(false);
  expect(check('用户要求以后先说距今多少年前到多少年前及持续时长。',q)).toBe(true);
 });
 it('不得从学校推断学历，助手学历陈述也不能补用户证据',()=>{
  const q='我的大学是海岸大学。';
  expect(check('用户在海岸大学读博士。',q)).toBe(false);
  expect(check('用户在海岸大学读博士。',q,{contextTurns:[{role:'user',content:q},{role:'assistant',content:'用户是博士。'}]})).toBe(false);
  expect(check('用户在海岸大学读博士。','我在海岸大学读博士。')).toBe(true);
 });
 it('只验证家乡不能让复合卡年龄也获得直接证据',()=>{
  expect(check('用户是海城人，今年二十四岁。','我是海城人。')).toBe(false);
  expect(check('用户是海城人，今年二十四岁。','我是海城人，今年二十四岁。')).toBe(true);
 });
 it('重复证据不能把九点改期合并回九点半',()=>{
  expect(check('用户希望以后每晚九点半开始练琴。','以后每晚九点开始练琴。')).toBe(false);
  expect(check('用户希望以后每晚开始练琴。','以后每晚九点开始练琴。')).toBe(false);
  expect(check('用户希望以后每晚21:00开始练琴。','以后每晚九点开始练琴。')).toBe(false); // no implicit AM/PM conversion
  expect(check('用户希望以后每晚9点开始练琴。','以后每晚九点开始练琴。')).toBe(true);
 });
 const conditional={id:'conditional',title:'不要擅自写入长期记忆',content:'这个说法未得到本人确认，仅供核对。只有当事人明确说过或确认过的线索才可采信。'};
 const absolute={id:'absolute',title:'不记录健康资料',content:'即使我明确说过，也不要记录我的健康资料。'};
 const metadata={evidence:['小林是我的朋友。'],contextTurns:[{role:'user',content:'小林是我的朋友。'}]};
 it('有来源后证据约束已满足，不能变成关系主题的永久禁记',()=>{
  expect(applicableMemoryRules([conditional],metadata)).toEqual([]);
  expect(applicableMemoryRules([{...conditional,title:'十、不要擅自写入长期记忆'}],metadata)).toEqual([]);
  expect(applicableMemoryRules([conditional],{evidence:['小林是我的朋友。'],contextTurns:[{role:'assistant',content:'小林是我的朋友。'}]})).toEqual([conditional]);
 });
 it('绝对禁记和混合规则继续执行，不因确认而消失',()=>{
  expect(applicableMemoryRules([conditional,absolute],metadata)).toEqual([absolute]);
  const mixed={...conditional,content:conditional.content+'不要记录我的姓名。'};
  expect(applicableMemoryRules([mixed],metadata)).toEqual([mixed]);
  for(const ban of ['请勿保存我的健康资料。','不能保存我的姓名。','不要再记录住址。','我的住址一律不存。']){
   const rule={...conditional,content:conditional.content+ban};expect(applicableMemoryRules([rule],metadata)).toEqual([rule]);
  }
 });
});
