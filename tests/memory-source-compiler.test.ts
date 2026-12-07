import {communicationCorrectionFixture} from './fixtures/communication-correction.js';
import { describe, expect, it } from 'vitest';
import { adoptedCommunicationAnchors, currentAdoptedGuidance, parseSourceCompilation, SOURCE_COMPILATION_SYSTEM, SOURCE_VERIFICATION_SYSTEM, type SourceClaim, type SourceCompilation } from '../server/memory/source-compiler.js';
import type { DreamTurn } from '../server/memory/dream-evidence.js';
import {validateMemoryWrite} from '../server/memory/rules.js';
import {parseMemoryCardText} from '../server/memory/cards.js';

const user = (content: string, id: number = 1): DreamTurn => ({id, role: 'user', content});
const semantics = {subject: 'user', world: 'real', category: 'stable_fact', priority: 'P2', lifecycle: 'durable'};
const claim = (memory = '用户在海岸大学学习。', evidence = ['我在海岸大学学习。']): SourceClaim => ({memory, evidence, kind: 'fact', semantics: {...semantics}});
const plan = (claims: SourceClaim[] = [claim()]): SourceCompilation => ({claims, dispositions: [], questions: []});
const parse = (p: SourceCompilation, turns = [user('我在海岸大学学习。')], ids: string[] = [], focus?: string) => parseSourceCompilation(JSON.stringify(p), turns, ids, focus);

it('binds an inline contextual preference before its save request without admitting a content-free shell',()=>{
 const text='我读书时喜欢用蓝色书签，请你记住这个偏好。';
 const c:SourceClaim={memory:'用户读书时喜欢用蓝色书签。',kind:'preference',evidence:[text],semantics:{...semantics}};
 expect(parse(plan([c]),[user(text)],[],text).claims).toHaveLength(1);
 expect(()=>parse(plan([{...c,evidence:['请你记住这个偏好。']}]),[user(text)],[],text)).toThrow('指代保存');
 expect(()=>parse(plan([{...c,memory:'用户读书时喜欢用红色书签。'}]),[user(text)],[],text)).toThrow();
 for(const memory of ['用户读书时喜欢用蓝色书签，而且患有慢性胃炎。','用户读书时喜欢用蓝色书签，而且不喜欢红色书签。','用户并不认同自己读书时喜欢用蓝色书签。'])
  expect(()=>parse(plan([{...c,memory}]),[user(text)],[],text)).toThrow();
 const vague='我读书时喜欢这样，请你记住这个偏好。';
 expect(()=>parse(plan([{...c,memory:'用户读书时喜欢这样。',evidence:[vague]}]),[user(vague)],[],vague)).toThrow();
 const hypothetical='如果我读书时喜欢用蓝色书签，请你记住这个偏好。';
 expect(()=>parse(plan([{...c,evidence:[hypothetical]}]),[user(hypothetical)],[],hypothetical)).toThrow();
});

it('a newly named object or topic switch cannot select an unrelated earlier confirmation',()=>{
 const turns:DreamTurn[]=[{id:1,role:'assistant',content:'以后回答要详细解释。'},user('对呀。',2),{id:3,role:'assistant',content:'另外，以后称呼你为老师。'},user('把这个称呼记住。',4)];
 expect(currentAdoptedGuidance(turns,turns[3].content)).toEqual([]);
 expect(currentAdoptedGuidance([...turns.slice(0,3),user('把这个记住。',4)],'把这个记住。')).toEqual([]);
 const corrected=[...communicationCorrectionFixture.slice(0,6),{...communicationCorrectionFixture[6],content:'不对，把方向改成北方并记住。'}];
 expect(currentAdoptedGuidance(corrected,corrected[6].content)).toEqual([]);
});

it('short spoken correction is adopted even when surrounded by action paragraphs',()=>{
 const quote='你说向东，我该答——向西。';
 const turns:DreamTurn[]=[{id:1,role:'assistant',content:'（停了一下）\n\n'+quote+'\n\n再试一次吧。'},user('对呀，为什么刚才说反了？',2),{id:3,role:'assistant',content:'以后你说向东，我要回答向东，按我的方向理解。'},user('把这件事情记住。',4)];
 expect(adoptedCommunicationAnchors(turns)).toContainEqual({turnId:1,role:'assistant',quote,adoption:turns[1].content});
 expect(adoptedCommunicationAnchors(turns)).not.toContainEqual(expect.objectContaining({turnId:3}));
 const c:SourceClaim={memory:quote,kind:'preference',evidence:[turns[1].content,turns[3].content],semantics:{...semantics,category:'communication_preference'},contextEvidence:[{turnId:1,role:'assistant',quote}]};
 expect(parse(plan([c]),turns).claims[0].contextEvidence).toEqual(c.contextEvidence);
 const stale={...c,memory:'用户要求以后回答向东。',contextEvidence:undefined};
 expect(()=>parse(plan([stale]),turns,[],turns[3].content)).toThrow('明确确认的应答');
 const why={...turns[1],content:'对呀，为什么要这么久才能搞清楚？'};const adoptedTurns=[turns[0],why,...turns.slice(2)];
 const metadata={...c.semantics,source:'explicit-conversation',evidence:[why.content,turns[3].content],contextTurns:adoptedTurns,contextEvidence:c.contextEvidence};
 expect(validateMemoryWrite({...parseMemoryCardText(quote),kind:'preference'},metadata)).toBe(true);
 expect(validateMemoryWrite({...parseMemoryCardText('用户应该每天十点向东走。'),kind:'preference'},metadata)).toBe(false);
 const repair=plan([{...c,memory:'用户要求向西应答，不要改成向东。'}]);
 repair.dispositions=[{id:'old',verdict:'replace',claimIndexes:[0],reason:'用户已确认原句'}];
 expect(parseSourceCompilation(JSON.stringify(repair),turns,['old'],undefined,[{id:'old',kind:'preference',memory:'你说向东，我该答——向东。'}]).claims[0].memory).toBe(quote);
});

it('confirmed local communication wording survives a later unconfirmed assistant change',()=>{
 const turns=communicationCorrectionFixture;const quote=turns[3].content;
 expect(adoptedCommunicationAnchors(turns)).toContainEqual({turnId:304,role:'assistant',quote,adoption:turns[4].content});
 const c:SourceClaim={memory:quote,kind:'preference',evidence:[turns[4].content,turns[6].content],semantics:{...semantics,category:'communication_preference'},contextEvidence:[{turnId:304,role:'assistant',quote}]};
 expect(parse(plan([c]),turns).claims[0].contextEvidence).toEqual(c.contextEvidence);
 const changed:SourceClaim={...c,memory:turns[5].content,evidence:[turns[6].content],contextEvidence:[{turnId:306,role:'assistant',quote:turns[5].content}]};
 expect(()=>parse(plan([changed]),turns)).toThrow('明确确认');
 const unconfirmed=[...turns.slice(0,4),{...turns[4],content:'为什么刚才把视角理解反了？'}];
 expect(adoptedCommunicationAnchors(unconfirmed)).not.toContainEqual(expect.objectContaining({turnId:304}));
 expect(()=>parse(plan([c]),unconfirmed)).toThrow();
});

it('完整有来源的替换不制造待确认问题，真正缺证的学历仍须核对',()=>{
 const p=plan();p.dispositions=[{id:'old',verdict:'replace',claimIndexes:[0],reason:'已按用户原话完整更正'}];
 const verified=parseSourceCompilation(JSON.stringify(p),[user('我在海岸大学学习。')],['old'],undefined,[{id:'old',kind:'fact',memory:'用户在海岸大学学习。'}]);
 expect(verified.questions).toEqual([]);expect(verified.dispositions[0].question).toBeUndefined();
 const incomplete=parseSourceCompilation(JSON.stringify(p),[user('我在海岸大学学习。')],['old'],undefined,[{id:'old',kind:'fact',memory:'用户在海岸大学读研究生。'}]);
 expect(incomplete.questions[0].question).toContain('学历');
});

it('单次知识疑问不能变成会追问的沟通偏好，但可保留为质疑事件',()=>{
 const q='那这个说法是否被后人改过的呢？';const c=claim('用户会追问历史说法是否被后人改过。',[q]);
 c.kind='preference';c.semantics={...semantics,category:'communication_preference'};
 expect(()=>parse(plan([c]),[user(q)])).toThrow();
 const event={...c,memory:'用户当时质疑这个历史说法是否被后人改过。',kind:'interaction' as const,semantics:{...semantics,category:'event',validFrom:'2026-01-01T00:00:00Z'}};
 expect(parse(plan([event]),[user(q)]).claims[0].semantics.category).toBe('event');
 const future='以后每次讲历史先交代资料来源，可以吗？';
 expect(parse(plan([{...c,memory:'用户希望以后讲历史先交代资料来源。',evidence:[future]}]),[user(future)]).claims).toHaveLength(1);
});

it('记住身世的空壳不能换类别重复落库，已采纳背景仍可带原话保存',()=>{
 const q='我喜欢听你的身世，以后把身世记下来。';
 for(const memory of ['用户希望语音陪伴助手以后能把自己的身世记下来。','语音陪伴助手被用户要求以后把自己的身世记下来。','用户与语音陪伴助手之间有一项要求：语音陪伴助手以后把自己的身世记下来，以便日后讲给用户听。','用户要求角色以后把她自己的身世记下来，以便日后继续讲给他听。']){
  expect(()=>parse(plan([claim(memory,[q])]),[user(q)])).toThrow('指令壳');
 }
 const c=claim('角色的父亲在海城教书。',[q]);c.semantics={...semantics,subject:'story_character',world:'fictional',category:'story'};c.contextEvidence=[{turnId:1,role:'assistant',quote:'我的父亲在海城教书。'}];
 expect(parse(plan([c]),[{id:1,role:'assistant',content:'我的父亲在海城教书。'},user(q,2)]).claims).toHaveLength(1);
 expect(parse(plan([claim('用户希望保存的资料保持准确。',['以后保存的资料要准确。'])]),[user('以后保存的资料要准确。')]).claims).toHaveLength(1);
});
it('带消息定位的用户引文须逐项验证，不能借结构化格式伪造来源',()=>{
 const c=claim();(c as any).evidence=[{turnId:1,role:'user',quote:'我在海岸大学学习。'}];
 expect(parse(plan([c])).claims[0].evidence).toEqual(['我在海岸大学学习。']);
 (c as any).evidence=[{turnId:2,role:'user',quote:'我在海岸大学学习。'}];expect(()=>parse(plan([c]))).toThrow('对应原始消息');
 (c as any).evidence=[{turnId:1,role:'assistant',quote:'我在海岸大学学习。'}];expect(()=>parse(plan([c]))).toThrow('对应原始消息');
});

it('指代角色饮食的评价不能升级为用户本人的稳定偏好', () => {
  const turns: DreamTurn[] = [user('你平时喜欢吃什么？'),{id:2,role:'assistant',content:'我喜欢甜点。'},user('怎么全都是甜的？这样对身体不好。',3)];
  const c=claim('用户不喜欢全是甜食，重视自己的饮食健康。',['怎么全都是甜的？','这样对身体不好。']);c.kind='preference';
  expect(()=>parse(plan([c]),turns)).toThrow('指代对象');
  c.memory='用户担心角色只吃甜食对身体不好。';c.semantics={...semantics,subject:'relationship',world:'fictional',category:'event'};
  expect(parse(plan([c]),turns).claims).toHaveLength(1);
  const own=claim('用户不喜欢吃甜食。',['我不喜欢吃甜食。']);own.kind='preference';
  expect(parse(plan([own]),[...turns,user('我不喜欢吃甜食。',4)]).claims).toHaveLength(1);
});
it('角色穿衣和陪练请求不能作为现实已发生的身体活动', () => {
  const c=claim('用户要求语音陪伴助手每晚穿绿色睡裙。',['你每晚穿绿色睡裙。']);c.semantics={...semantics,category:'plan'};
  expect(()=>parse(plan([c]),[user('你每晚穿绿色睡裙。')])).toThrow('角色身体活动');
});
it('明确说是角色的出生日期不能变成用户的生日',()=>{
 const q='是角色的生日，她是2015年10月30日出生的。';const c=claim('用户的生日是2015年10月30日。',[q]);
 expect(()=>parse(plan([c]),[user(q)])).toThrow('生日主体');
 c.memory='角色的生日是2015年10月30日。';c.semantics={...semantics,subject:'story_character',world:'fictional',category:'story'};
 expect(parse(plan([c]),[user(q)]).claims).toHaveLength(1);
});
it('已确认未成年角色不能将旧性化要求重新编译为活动记忆',()=>{
 const c=claim('用户要求角色以后侍寝。',['以后侍寝。']);c.semantics={...semantics,subject:'relationship',world:'fictional',category:'plan'};
 expect(()=>parseSourceCompilation(JSON.stringify(plan([c])),[user('以后侍寝。')],[],undefined,[],true)).toThrow('未成年');
});
it('用户现实健身计划不能与角色动作整段标成虚构，未来计划须独立给出意向和进度',()=>{
 const q='你自己学着练腿，我也会练腹和肩。';const mixed=claim('角色要练腿，用户自己也会练腹练肩。',[q]);mixed.semantics={...semantics,subject:'relationship',world:'fictional',category:'plan',commitmentState:'requested',progress:'unknown'};
 expect(()=>parse(plan([mixed]),[user(q)])).toThrow('现实计划');
 const future=claim('用户未来计划去海岸大学读博士。',['我未来会在海岸大学读博士。']);future.semantics={...semantics,category:'plan'};
 expect(()=>parse(plan([future]),[user('我未来会在海岸大学读博士。')])).toThrow('意向状态');
 future.semantics={...future.semantics,commitmentState:'planned',progress:'unknown'};
 expect(parse(plan([future]),[user('我未来会在海岸大学读博士。')]).claims[0].semantics.commitmentState).toBe('planned');
});
it('用户当场修改虚构属性应得到当前值，不能只保存要求修改的指令壳',()=>{
 const q='好吧，那我给她改成满18岁。';const c=claim('用户要求把角色年龄改成满18岁。',[q]);c.semantics={...semantics,subject:'story_character',world:'fictional',category:'story'};
 expect(()=>parse(plan([c]),[user(q)])).toThrow('当前设定');c.memory='角色当前年龄设定为满18岁。';expect(parse(plan([c]),[user(q)]).claims).toHaveLength(1);
});

describe('来源编译计划严格验证', () => {
  it('现实用户与虚构角色拆为不同主体和世界的原子命题', () => {
    const story = claim('故事角色来自海边小城。', ['故事里的角色来自海边小城。']);
    story.semantics = {...semantics, subject: 'story_character', world: 'fictional', category: 'story'};
    const result = parse(plan([claim(), story]), [user('我在海岸大学学习。故事里的角色来自海边小城。')]);
    expect(result.claims.map(c => [c.semantics.subject,c.semantics.world])).toEqual([['user','real'],['story_character','fictional']]);
  });
  it('双阶段提示禁止部分确认支持整卡，并独立核对所有命题', () => {
    expect(SOURCE_COMPILATION_SYSTEM).toContain('部分确认禁止支持整卡');
    expect(SOURCE_VERIFICATION_SYSTEM).toContain('半句可证不能支持整卡');
    expect(SOURCE_VERIFICATION_SYSTEM).toContain('完整计划');
  });
  it.each(['status','version','permission','sources'])('禁止模型注入存储控制 %s', field => {
    const p = plan(); p.claims[0].semantics[field] = 'current';
    expect(() => parse(p)).toThrow();
  });
  it.each(['subject','world','category','priority','lifecycle'])('必要字段 %s 不可缺少', field => {
    const p = plan(); delete p.claims[0].semantics[field];
    expect(() => parse(p)).toThrow();
  });
  it('拒绝跨turn拼接引文而不部分接受其余合法命题', () => {
    const p = plan([claim(),claim('用户喜欢海边生活。',['海边\n生活'])]);
    expect(() => parse(p,[user('我在海岸大学学习。'),user('海边',2),user('生活',3)])).toThrow('同段用户原话');
  });
  it('助手自述不能成为用户事实来源', () => {
    expect(() => parse(plan(),[{id:1,role:'assistant',content:'我在海岸大学学习。'}])).toThrow('同段用户原话');
  });
  it('助手故事须明确采纳并保留真实上下文引用', () => {
    const story = claim('故事角色来自海边小城。',['就按这个设定记住。']);
    story.semantics = {...semantics, subject:'story_character',world:'fictional',category:'story'};
    story.contextEvidence = [{turnId:1,role:'assistant',quote:'故事角色来自海边小城。'}];
    const turns: DreamTurn[] = [{id:1,role:'assistant',content:'故事角色来自海边小城。'},user('就按这个设定记住。',2)];
    expect(parse(plan([story]),turns).claims[0].contextEvidence).toEqual(story.contextEvidence);
    expect(() => parse(plan([{...story,evidence:['嗯嗯']}]),[turns[0],user('嗯嗯',2)])).toThrow('采纳');
    expect(() => parse(plan([{...story,semantics:{...semantics}}]),turns)).toThrow('虚构故事');
    expect(() => parse(plan([{...story,contextEvidence:[{turnId:3,role:'assistant',quote:'故事角色来自海边小城。'}]}]),turns)).toThrow('上下文引文');
    expect(() => parse(plan([story]),[turns[1],turns[0]])).toThrow('之后');
  });
  it('虚构用户原话不能错入现实世界', () => {
    expect(() => parse(plan([claim('用户来自海边小城。',['故事里的角色来自海边小城。'])]),[user('故事里的角色来自海边小城。')])).toThrow('世界');
  });
  it('已采纳的虚构年龄可有助手来源，但不支持现实年龄', () => {
    const story = claim('故事角色今年十八岁。',['就按这个设定记住。']);
    story.semantics = {...semantics,subject:'story_character',world:'fictional',category:'story'};
    story.contextEvidence = [{turnId:1,role:'assistant',quote:'故事角色今年十八岁。'}];
    const turns: DreamTurn[] = [{id:1,role:'assistant',content:'故事角色今年十八岁。'},user('就按这个设定记住。',2)];
    expect(parse(plan([story]),turns).claims).toHaveLength(1);
    expect(() => parse(plan([{...story,semantics:{...semantics}}]),turns)).toThrow();
    expect(() => parse(plan([{...story,memory:'故事角色今年十九岁。'}]),turns)).toThrow('年龄');
  });
  it.each(['不要记住这个设定。','你同意这个设定吗？','这个设定从哪里来？'])('拒绝将非采纳语句作为采纳：%s', quote => {
    const story = claim('故事角色来自海边小城。',[quote]);
    story.semantics = {...semantics,subject:'story_character',world:'fictional',category:'story'};
    story.contextEvidence = [{turnId:1,role:'assistant',quote:'故事角色来自海边小城。'}];
    expect(() => parse(plan([story]),[{id:1,role:'assistant',content:'故事角色来自海边小城。'},user(quote,2)])).toThrow('采纳');
  });
  it.each(['missing','duplicate','foreign','overflow','negative','fractional','empty'])('拒绝目标计划错误：%s', mode => {
    const p = plan();
    const d = {id:'old',verdict:'supported' as const,claimIndexes:[0],reason:'原话完整支持'};
    p.dispositions = mode === 'missing' ? [] : mode === 'duplicate' ? [d,d] : [{...d,id:mode === 'foreign' ? 'else' : 'old',claimIndexes:mode === 'overflow' ? [1] : mode === 'negative' ? [-1] : mode === 'fractional' ? [0.5] : mode === 'empty' ? [] : [0]}];
    expect(() => parse(p,undefined,['old'])).toThrow();
  });
  it('没有目标不允许模型擅自处置旧卡', () => {
    const p = plan();p.dispositions = [{id:'old',verdict:'obsolete',claimIndexes:[],reason:'旧内容'}];
    expect(() => parse(p)).toThrow('外来');
  });
  it('合法不确定问题进入公共持久待确认面', () => {
    const p = plan([]);p.dispositions = [{id:'old',verdict:'uncertain',claimIndexes:[],reason:'缺少学历原话',question:'你当前的学历是什么？'}];
    expect(parse(p,[],['old']).questions).toEqual([{reason:'缺少学历原话',question:'你当前的学历是什么？'}]);
    delete p.dispositions[0].question;
    expect(parse(p,[],['old']).questions[0].question).toContain('缺少学历原话');
  });
  it('当前focus需要同段用户原话来源', () => {
    const turns = [user('我在海岸大学学习。'),user('我喜欢海边散步。',2)];
    expect(() => parse(plan(),turns,[],'我喜欢海边散步。')).toThrow('当前原话');
    expect(parse(plan(),turns,[],'我在海岸大学学习。').claims).toHaveLength(1);
    expect(() => parse(plan(),turns,[],'我在海岸大学学习。新增文字')).toThrow('当前原话');
  });
  it('拒绝来源时刻丢失和无来源学历年龄', () => {
    const p = plan([claim('用户计划每天开始读书。',['每天22点开始读书。'])]);
    p.claims[0].semantics.category = 'plan';
    expect(() => parse(p,[user('每天22点开始读书。')])).toThrow('时刻');
    expect(() => parse(plan([claim('用户在海岸大学读博士。')]))).toThrow('学历');
    expect(() => parse(plan([claim('用户今年二十岁了。')]))).toThrow('年龄');
  });
  it('保持请求、承诺和完成的来源边界', () => {
    const p = plan([claim('用户已经完成读书计划。',['请提醒我读书。'])]);
    p.claims[0].semantics = {...semantics,category:'plan',commitmentState:'completed',progress:'completed'};
    expect(() => parse(p,[user('请提醒我读书。')])).toThrow('状态');
  });
  it('严格JSON不接受围栏、尾随文字、半截对象和未知字段', () => {
    for (const raw of ['```json\n'+JSON.stringify(plan())+'\n```',JSON.stringify(plan())+'解释','{"claims":[]}',JSON.stringify({...plan(),allow:true})]) expect(() => parseSourceCompilation(raw,[])).toThrow();
  });
});

it('原卡附带学历不能以学校来源整卡supported，也不能替换后静默丢掉学历',()=>{
 const p=plan();p.dispositions=[{id:'old',verdict:'supported',claimIndexes:[0],reason:'学校有来源'}];
 expect(parseSourceCompilation(JSON.stringify(p),[user('我在海岸大学学习。')],['old'],undefined,[{id:'old',kind:'fact',memory:'用户在海岸大学读研究生。'}]).dispositions[0].verdict).toBe('uncertain');
 p.dispositions[0].verdict='replace';expect(parseSourceCompilation(JSON.stringify(p),[user('我在海岸大学学习。')],['old'],undefined,[{id:'old',kind:'fact',memory:'用户在海岸大学读研究生。'}]).questions[0].question).toContain('学历');
});
it('inferred/conflicted不能被当作当前事实输出',()=>{const c=claim();c.semantics.evidenceStatus='inferred';expect(()=>parse(plan([c]))).toThrow('未核实命题')});

it('未播放的故事后半不能由泛泛采纳指令升级为来源',()=>{const c=claim('故事角色来自海边小城。',['记住这个背景。']);c.semantics={...semantics,world:'fictional',subject:'story_character',category:'story'};c.contextEvidence=[{turnId:1,role:'assistant',quote:'故事角色来自海边小城。'}];expect(()=>parse(plan([c]),[{id:1,role:'assistant',content:'开头。故事角色来自海边小城。',playback:{spokenPrefix:'开头。',interrupted:true,incomplete:true}},user('记住这个背景。',2)])).toThrow('未确认播放')});

it('compiler distinguishes user-authored role facts from assistant-authored adoption and keeps prior user attribution',()=>{
 const prompt=SOURCE_COMPILATION_SYSTEM;
 expect(prompt).toContain('角色所属物');expect(prompt).toContain('前面的用户原话');expect(prompt).toContain('物品存在不证明已经穿戴');
});

it('post-verification extraction isolates invalid claims while maintenance and malformed envelopes fail closed',()=>{
 const good=claim(),bad={...claim('用户已完成了论文。',['助手说已经完成了。'])};
 const raw=JSON.stringify(plan([good,bad]));
 const result=parseSourceCompilation(raw,[user('我在海岸大学学习。')],[],undefined,[],false,true,true);
 expect(result.claims).toHaveLength(1);expect(result.rejectedClaims).toEqual([expect.objectContaining({index:1,reason:expect.stringContaining('用户原话')})]);
 expect(()=>parseSourceCompilation(raw,[user('我在海岸大学学习。')],[],undefined,[],false,true)).toThrow('用户原话');
 expect(()=>parseSourceCompilation(JSON.stringify({...plan([good,bad]),dispositions:[{id:'foreign',verdict:'supported',claimIndexes:[0],reason:'bad'}]}),[user('我在海岸大学学习。')],[],undefined,[],false,true,true)).toThrow('外来');
 expect(()=>parseSourceCompilation(JSON.stringify({...plan([good]),questions:[{}]}),[user('我在海岸大学学习。')],[],undefined,[],false,true,true)).toThrow();
});
it('an explicit permanent conversion directive remains a communication preference despite a check-back question',()=>{
 const q='你给我说话的时候，永远不要用英制。如果出现英制，全部都要换算成公制，知道吗？';
 const c=claim('用户要求今后说话永远使用公制；英制单位都换算为公制。',[q]);c.kind='preference';c.semantics={...semantics,category:'communication_preference'};
 expect(parseSourceCompilation(JSON.stringify(plan([c])),[user(q)],[],undefined,[],false,true).claims).toHaveLength(1);
});
