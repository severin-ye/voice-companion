import { describe, expect, it } from 'vitest';
import { buildConsolidationCards, CONSOLIDATION_GROUPING_SYSTEM, CONSOLIDATION_GROUPING_REVIEW_SYSTEM } from '../server/memory/consolidation-evidence.js';
import { deriveRecord, sourcesFor } from '../server/memory/evidence.js';
import type { DreamTurn } from '../server/memory/dream-evidence.js';
import type { SourceClaim, SourceCompilation } from '../server/memory/source-compiler.js';

const semantics = {subject:'user', world:'real', category:'stable_fact', priority:'P2', lifecycle:'durable'};
const user = (content:string, id:number|string=1, sessionId='session'):DreamTurn => ({id,role:'user',content,sessionId,createdAt:'2026-01-01T00:00:00Z'});
const claim = (memory='用户在海岸大学学习。', quote='我在海岸大学学习。', scope:Record<string,unknown>={}):SourceClaim => ({memory,evidence:[quote],kind:'fact',semantics:{...semantics,...scope}});
const compilation = (claims:SourceClaim[]):SourceCompilation => ({claims,dispositions:[],questions:[]});
const group = (...claimIndexes:number[]) => ({groups:[{title:'学习情况',claimIndexes}]});
const a=claim(), b=claim('用户主修海洋科学。','我主修海洋科学。');
const turns=[user(a.evidence[0]),user(b.evidence[0],2)];

describe('来源约束的互补综合卡',()=>{
 it('互补事实确定性组合且每条仅映射自己的精确来源',()=>{
  const input=compilation([a,b]);const before=structuredClone(input);
  const result=buildConsolidationCards(input,turns,[],group(0,1));
  expect(result.cards).toHaveLength(1);
  expect(result.cards[0]).toMatchObject({title:'学习情况',kind:'fact',claimIndexes:[0,1],content:`${a.memory}\n\n${b.memory}`});
  expect(result.cards[0].facts.map(f=>f.memory)).toEqual([a.memory,b.memory]);
  expect(result.cards[0].facts.map(f=>f.sources)).toEqual([sourcesFor(a.evidence,turns),sourcesFor(b.evidence,turns)]);
  expect(result.cards[0].metadata.evidenceStatus).toBe('direct');
  expect(input).toEqual(before);
 });
 it('会话范围保留实际会话身份，不把不同会话的临时事实强并',()=>{
  const claims=[{...a,semantics:{...a.semantics,lifecycle:'session'}},{...b,semantics:{...b.semantics,lifecycle:'session'}}];
  expect(buildConsolidationCards(compilation(claims),turns,[],group(0,1)).cards[0].metadata.sessionId).toBe('session');
  expect(()=>buildConsolidationCards(compilation(claims),[turns[0],{...turns[1],sessionId:'another'}],[],group(0,1))).toThrow(/会话/);
 });
 it('正文移除旧标题但事实保留原始memory，fact ID不受排序、分组标题影响',()=>{
  const titled={...a,memory:'## 学校\n\n'+a.memory};const input=compilation([titled,b]);
  const first=buildConsolidationCards(input,turns,[],group(0,1));
  const second=buildConsolidationCards(compilation([b,titled]),turns,[],{groups:[{title:'独立事实',claimIndexes:[1]},{title:'另一事实',claimIndexes:[0]}]});
  expect(first.cards[0].content).toBe(`${a.memory}\n\n${b.memory}`);
  expect(first.cards[0].facts[0].memory).toBe(titled.memory);
  expect(first.cards[0].facts[0].id).toBe(second.cards[0].facts[0].id);
  expect(first.cards[0].facts[0].id).not.toBe(first.cards[0].facts[1].id);
 });
 it('重复引文和重复turn不增加证据数，不抹掉另一个session的同号来源',()=>{
  const c={...a,evidence:[...a.evidence,...a.evidence]};
  const sourceTurns=[turns[0],turns[0],user(a.evidence[0],1,'another')];
  const result=buildConsolidationCards(compilation([c]),sourceTurns,[],group(0));
  expect(result.cards[0].facts[0].sources).toHaveLength(2);
  expect(result.cards[0].metadata.evidenceStatus).toBe('direct');
 });
 it('多个旧卡可指向同一个已验证claim，不重复生成或删除事实',()=>{
  const targets=['old-a','old-b'].map(id=>deriveRecord(id,a.memory,'fact',{}));
  const input=compilation([a]);input.dispositions=targets.map(t=>({id:t.id,verdict:'replace',claimIndexes:[0],reason:'同一原始命题'}));
  expect(buildConsolidationCards(input,turns,targets,group(0)).cards[0].facts).toHaveLength(1);
 });
 it.each([
  {groups:[]}, group(0), group(0,0,1), group(0,1,2), group(-1,0,1), group(0,0.5,1),
  {groups:[{title:'甲',claimIndexes:[0]},{title:'乙',claimIndexes:[0,1]}]},
 ])('缺失、重用、外来和非整数claim拒绝整个计划：%j',proposal=>{
  expect(()=>buildConsolidationCards(compilation([a,b]),turns,[],proposal)).toThrow();
 });
 it.each(['content','memory','facts','metadata','kind'])('禁止分组模型用%s字段发明正文或状态',field=>{
  const proposal=group(0);Object.assign(proposal.groups[0],{[field]:'用户已经获得博士学位。'});
  expect(()=>buildConsolidationCards(compilation([a]),turns,[],proposal)).toThrow();
 });
 it('顶层未知字段和非对象分组拒绝',()=>{
  for(const proposal of [{...group(0),approved:true},{groups:[null]},[],null]) expect(()=>buildConsolidationCards(compilation([a]),turns,[],proposal)).toThrow();
 });
 it.each(['subject','world','category','priority','lifecycle','validFrom','validTo','reviewAfter','eventId','evidenceStatus'])('不同标量范围%s不能强并，但可以独立分组',field=>{
  const differing:Record<string,string>={subject:'assistant',world:'quoted',category:'event',priority:'P1',lifecycle:'active',validFrom:'2025-01-01',validTo:'2027-01-01',reviewAfter:'2027-01-01',eventId:'event-b',evidenceStatus:'confirmed'};
  const changed={...b,semantics:{...b.semantics,[field]:differing[field]}};
  expect(()=>buildConsolidationCards(compilation([a,changed]),turns,[],group(0,1))).toThrow();
  expect(buildConsolidationCards(compilation([a,changed]),turns,[],{groups:[{title:'学校',claimIndexes:[0]},{title:'专业',claimIndexes:[1]}]}).cards).toHaveLength(2);
 });
 it('不同kind、承诺或执行进度不能强并',()=>{
  expect(()=>buildConsolidationCards(compilation([a,{...b,kind:'preference'}]),turns,[],group(0,1))).toThrow();
  const planned=claim('用户计划去海岸大学。','我计划去海岸大学。',{category:'plan',commitmentState:'planned',progress:'unknown'});
  const requested=claim('用户请求提醒读书。','请提醒我读书。',{category:'plan',commitmentState:'requested',progress:'unknown'});
  expect(()=>buildConsolidationCards(compilation([planned,requested]),[user(planned.evidence[0]),user(requested.evidence[0],2)],[],group(0,1))).toThrow();
  const done=claim('用户已经完成阅读。','我已经完成阅读。',{category:'plan',commitmentState:'completed',progress:'completed'});
  expect(()=>buildConsolidationCards(compilation([planned,done]),[user(planned.evidence[0]),user(done.evidence[0],2)],[],group(0,1))).toThrow();
 });
 it.each([
  [claim('用户每天阅读20分钟。','我每天阅读20分钟。'),claim('用户每天阅读30分钟。','我每天阅读30分钟。')],
  [claim('用户喜欢喝茶。','我喜欢喝茶。'),claim('用户不喜欢喝茶。','我不喜欢喝茶。')],
  [claim('用户只有周末才阅读。','我只有周末才阅读。'),claim('用户只有工作日才阅读。','我只有工作日才阅读。')],
 ])('数字、否定、条件差异应拆开，不根据文字相似吞并', (left,right)=>{
  const sourceTurns=[user(left.evidence[0]),user(right.evidence[0],2)];
  expect(()=>buildConsolidationCards(compilation([left,right]),sourceTurns,[],group(0,1))).toThrow();
  expect(buildConsolidationCards(compilation([left,right]),sourceTurns,[],{groups:[{title:'第一条',claimIndexes:[0]},{title:'第二条',claimIndexes:[1]}]}).cards.flatMap(c=>c.facts)).toHaveLength(2);
 });
 it('不同数字边界不能通过A近似B近似C的链式关系合并',()=>{
  const claims=[claim('用户每天阅读20分钟。','我每天阅读20分钟。'),b,claim('用户每天阅读30分钟。','我每天阅读30分钟。')];
  expect(()=>buildConsolidationCards(compilation(claims),claims.map((c,i)=>user(c.evidence[0],i)),[],group(0,1,2))).toThrow();
 });
 it('没有来源、助手冒充用户、错误世界及伪造语义字段均拒绝',()=>{
  const bad=[{...a,evidence:[]},{...a,evidence:['不存在的引文']},{...a,semantics:{...a.semantics,status:'current'}}];
  for(const c of bad) expect(()=>buildConsolidationCards(compilation([c]),turns,[],group(0))).toThrow();
  expect(()=>buildConsolidationCards(compilation([a]),[{...turns[0],role:'assistant'}],[],group(0))).toThrow();
  const fictional=claim('用户来自海边小城。','故事里的角色来自海边小城。');
  expect(()=>buildConsolidationCards(compilation([fictional]),[user(fictional.evidence[0])],[],group(0))).toThrow();
 });
 it('保留已采纳故事的用户证据和助手上下文定位',()=>{
  const story=claim('角色的父亲在海城教书。','就按这个设定记住。',{subject:'story_character',world:'fictional',category:'story'});
  story.contextEvidence=[{turnId:1,role:'assistant',quote:'我的父亲在海城教书。'}];
  const result=buildConsolidationCards(compilation([story]),[{id:1,role:'assistant',content:'我的父亲在海城教书。'},user(story.evidence[0],2)],[],group(0));
  expect(result.cards[0].facts[0].sources.map(s=>s.role)).toEqual(['user','assistant']);
 });
 it('旧卡必须完整且唯一处置；规则supported允许无claim原样保留',()=>{
  const target=deriveRecord('old',a.memory,'fact',{});const input=compilation([a]);
  expect(()=>buildConsolidationCards(input,turns,[target],group(0))).toThrow();
  for(const disposition of [
   {id:'unknown',verdict:'obsolete',claimIndexes:[],reason:'旧记录'},
   {id:'old',verdict:'unknown',claimIndexes:[],reason:'未知'},
   {id:'old',verdict:'supported',claimIndexes:[],reason:'缺失命题'},
  ]) expect(()=>buildConsolidationCards({...input,dispositions:[disposition] as any},turns,[target],group(0))).toThrow();
  const d={id:'old',verdict:'replace' as const,claimIndexes:[0],reason:'来源更正'};
  expect(()=>buildConsolidationCards({...input,dispositions:[d,d]},turns,[target],group(0))).toThrow();
  const rule=deriveRecord('rule','请保留所有原始记录。','rule',{});
  const rulePlan:SourceCompilation={claims:[],dispositions:[{id:'rule',verdict:'supported',claimIndexes:[],reason:'规则原样保留'}],questions:[]};
  expect(buildConsolidationCards(rulePlan,[],[rule],{groups:[]})).toEqual({cards:[],questions:[]});
  expect(rule.memory).toBe('请保留所有原始记录。');
 });
 it('问题去重，补证不把confirmed或direct升成更高等级',()=>{
  const input=compilation([a]);input.questions=[{reason:'待核对',question:'请确认学校？'},{reason:'同一问题',question:'请确认学校？'}];
  expect(buildConsolidationCards(input,turns,[],group(0)).questions).toEqual(['请确认学校？']);
  const confirmed={...a,semantics:{...a.semantics,evidenceStatus:'confirmed'}};
  expect(buildConsolidationCards(compilation([confirmed]),turns,[],group(0)).cards[0].metadata.evidenceStatus).toBe('confirmed');
 });
 it('组最多4个事实、标题最多48字且不允许换行，正文有界',()=>{
  const claims=Array.from({length:5},()=>a);
  expect(()=>buildConsolidationCards(compilation(claims),turns,[],group(0,1,2,3,4))).toThrow();
  for(const title of ['', '字'.repeat(49),'学校\n博士']) expect(()=>buildConsolidationCards(compilation([a]),turns,[],{groups:[{title,claimIndexes:[0]}]})).toThrow();
 });
 it('生成及独立审核提示明确保护逐事实来源和完整覆盖',()=>{
  for(const prompt of [CONSOLIDATION_GROUPING_SYSTEM,CONSOLIDATION_GROUPING_REVIEW_SYSTEM]){
   expect(prompt).toContain('claimIndexes');expect(prompt).toContain('正文');expect(prompt).toContain('恰好一次');expect(prompt).toContain('否定');expect(prompt).toContain('数字');
  }
 });
});
