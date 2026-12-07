import {expect,it,vi,beforeEach} from 'vitest';
vi.mock('../server/deepseek-tools.js',()=>({searchOfficial:vi.fn(),fetchOfficial:vi.fn(),DeepSeekToolError:class extends Error{}}));
import {searchOfficial,fetchOfficial} from '../server/deepseek-tools.js';
import {runPreflightConversation,buildPreflightInstructions,preflightHistory,type RetrievalPlan,type PreflightAnswer} from '../server/agent/preflight.js';
import {setPromptOverrideReader} from '../shared/prompt-runtime.js';
import type {ChatInput} from '../server/chat.js';
import {appendLocalClockContext} from '../shared/local-clock.js';
const none:RetrievalPlan={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
const base:ChatInput={requested:'deepseek',system:'业务人设',user:'今天好累。',env:{DEEPSEEK_API_KEY:'fixture'},webSearch:true};
it('binds a short correction to the nearest user utterance for both planning and answering without rewriting it',async()=>{
 const history=[{role:'user' as const,content:'先前讨论的园艺方法有哪些？'},
  {role:'assistant' as const,content:'旧话题的园艺说明。'},
  {role:'user' as const,content:'清代马云的习俗有哪些？'},
  {role:'assistant' as const,content:'马云是指园艺师吗？'}];
 const input={...base,user:'我说满人。',history,currentUserSourceStatus:'pending' as const};
 const expected={kind:'explicit_asr_correction',sourceStatus:'pending',binding:{word:'满人',correction:{content:input.user},original:{content:history[2].content}}};
 await runPreflightConversation(input,async state=>{
  expect(state).toMatchObject({currentRequest:input.user,currentTurnFocus:expected});expect(state.history).toEqual([history[2]]);return none;
 },async messages=>{
  expect(messages.at(-1)).toEqual({role:'user',content:input.user});
  expect(JSON.parse(messages.at(-2)!.content!)).toMatchObject({currentTurnFocus:expected});
  expect(messages.slice(1,-2)).toEqual([history[2]]);
  expect(messages[0].content).toContain('助手猜测');return '回应当前被纠正的话。';
 });
 expect(input.user).toBe('我说满人。');expect(history[2].content).toBe('清代马云的习俗有哪些？');expect(history).toHaveLength(4);
});
it('does not bind quoted correction language or invent an original user source',async()=>{
 for(const input of [{...base,user:'翻译“我说满人”。',history:[{role:'user' as const,content:'旧话题。'}]},
  {...base,user:'我说满人。',history:[{role:'assistant' as const,content:'助手猜测。'}]}]){
  await runPreflightConversation(input,async state=>{expect(state).not.toHaveProperty('currentTurnFocus');return none;},
   async messages=>{expect(JSON.parse(messages.at(-2)!.content!)).not.toHaveProperty('currentTurnFocus');return '保留原请求。';});
 }
});
it.each([['昨天睡得很好，按这个信息接着聊。',false],['服务器当前时间是多少？',true]] as const)(
 'only exposes the runtime clock when it is requested: %s',async(user,expected)=>{
  const system=appendLocalClockContext('业务人设',new Date('2026-11-10T18:00:00Z'),'Asia/Seoul');
  await runPreflightConversation({...base,user,system},async()=>none,async messages=>{
   expect(messages[0].content?.includes('[当前 Windows 本地时间]')).toBe(expected);
   expect(messages[0].content).toContain('业务人设');return '依据已知内容回答。';
  });
 });
beforeEach(()=>vi.resetAllMocks());
it('retains every turn and pending qualification without duplicating storage metadata in planning',()=>{
 const history=[{role:'user' as const,content:'保留原文',recognition:{status:'pending'},id:123,largeReceipt:'x'.repeat(10000)},{role:'assistant' as const,content:'保留回答'}];
 expect(preflightHistory(history)).toEqual([{role:'user',content:'[语音识别待核，不能视为已确认原话]\n保留原文'},{role:'assistant',content:'保留回答'}]);
});
it('rereads saved decision policies without generating a candidate',()=>{
 const restore=setPromptOverrideReader(id=>id==='agent.conversation.03'?'saved memory policy':id==='agent.conversation.06'?'saved search policy':undefined);
 try {expect(buildPreflightInstructions()).toContain('saved memory policy');expect(buildPreflightInstructions()).toContain('saved search policy');}finally{restore();}
});
it('reports unavailable tools when a request needs them instead of answering ungrounded',async()=>{
 const answer=vi.fn();
 const result=await runPreflightConversation({...base,env:{},user:'请联网查今天首尔天气。'},async state=>{
  expect(state.searchAvailable).toBe(false);return {...none,publicSearchQuery:'首尔 今日 天气'};
 },answer);
 expect(answer).not.toHaveBeenCalled();expect(result.text).toContain('联网工具不可用');
});
it('asks for a missing prerequisite before searching, without another answer-model round',async()=>{
 const memory=vi.fn(),answer=vi.fn();
 const result=await runPreflightConversation({...base,user:'附近的机构周末开门吗？',agent:{queryMemory:memory}},
  async()=>({...none,clarificationQuestion:'还不知道具体地点，用户问的是哪座城市、哪一家机构？'}),answer);
 expect(result.text).toContain('哪座城市');expect(memory).not.toHaveBeenCalled();expect(searchOfficial).not.toHaveBeenCalled();expect(answer).not.toHaveBeenCalled();
});
it('plans before any answer, without a candidate, and answers exactly once',async()=>{
 const order:string[]=[];const memory=vi.fn();
 const r=await runPreflightConversation({...base,agent:{queryMemory:memory}},async input=>{order.push('plan');expect(input).not.toHaveProperty('candidate');expect(input.currentRequest).toBe(base.user);return none;},async()=>{order.push('answer');return '休息一会儿吧。';});
 expect(order).toEqual(['plan','answer']);expect(memory).not.toHaveBeenCalled();expect(searchOfficial).not.toHaveBeenCalled();expect(r.text).toContain('休息');
});
it('keeps the actual request last so only-last-user rules cannot target receipt JSON',async()=>{
 const answer=vi.fn(async messages=>{
  expect(messages.at(-1)).toEqual({role:'user',content:'我问的是你的想法，不是我的。'});
  expect(messages.at(-2).content).toContain('actual_retrieval_receipts');return '我喜欢清淡一点的。';
 });
 await runPreflightConversation({...base,user:'我问的是你的想法，不是我的。'},async()=>none,answer);
});
it('preserves historical speaker roles and pending speech qualifications in the answer input',async()=>{
 const answer=vi.fn(async messages=>{
  expect(messages[1]).toEqual({role:'user',content:'[语音识别待核，不能视为已确认原话]\n未核定的地点'});
  expect(messages[2]).toEqual({role:'assistant',content:'上一条解释'});
  return '我说当前这一步。';
 });
 await runPreflightConversation({...base,user:'我问的是你。',history:[{role:'user',content:'未核定的地点',recognition:{status:'pending'}} as any,{role:'assistant',content:'上一条解释'}]},async()=>none,answer);
});
it('retrieves memory before final answer and does not generate a discarded draft',async()=>{
 const order:string[]=[];const memory=vi.fn(async()=>{order.push('memory');return {status:'ok' as const,data:{sources:[{memory:'猫叫栗子。'}]}};});
 const answer=vi.fn(async messages=>{order.push('answer');expect(JSON.stringify(messages)).toContain('猫叫栗子');return '猫叫栗子。';});
 await runPreflightConversation({...base,user:'我家的猫叫什么？',agent:{queryMemory:memory}},async()=>({ ...none,memoryQuery:'用户家的猫 名字'}),answer);
 expect(order).toEqual(['memory','answer']);expect(answer).toHaveBeenCalledOnce();
});
it('forces explicit personal recall if planner omits it and does not invent empty results',async()=>{
 const memory=vi.fn(async()=>({status:'empty' as const})),answer=vi.fn();
 const r=await runPreflightConversation({...base,user:'还记得我上次告诉你的书名吗？',agent:{queryMemory:memory}},async()=>none,answer);
 expect(memory).toHaveBeenCalledOnce();expect(answer).not.toHaveBeenCalled();expect(r.text).toContain('没有找到');
});
it.each(['empty','unavailable','error'] as const)('keeps recall %s honest and role-natural without exposing the storage workflow',async status=>{
 const memory=vi.fn(async()=>({status})),answer=vi.fn();
 const result=await runPreflightConversation({...base,user:'还记得我上次告诉你的书名吗？',agent:{queryMemory:memory}},async()=>none,answer);
 expect(answer).not.toHaveBeenCalled();expect(memory).toHaveBeenCalledOnce();
 expect(result.text).toContain('用户');expect(result.text).not.toMatch(/记忆库|查询工具|查询记忆|数据库/);
 if(status==='empty')expect(result.text).toContain('不代表用户以前没有说过');
 else {expect(result.text).toContain('没能核对');expect(result.text).not.toMatch(/想起来了|不愿|忘了|没有说过/);}
});
it('can answer the current question after an unnecessary empty recall without inventing a memory',async()=>{
 const memory=vi.fn(async()=>({status:'empty' as const}));
 const answer=vi.fn(async messages=>{
   expect(messages.map((message:{content?:string})=>message.content||'').join('\n')).toContain('"status":"empty"');
   return '用户说的第二个，是哪一本书？';
 });
 const result=await runPreflightConversation({...base,user:'我喜欢第二个。',history:[{role:'user',content:'刚才提到两本书，但没有给出顺序。'}],agent:{queryMemory:memory}},
   async()=>({...none,memoryQuery:'第二本书'}),answer);
 expect(answer).toHaveBeenCalledOnce();expect(result.text).toContain('哪一本书');
});
it('searches and reads source bodies before the only answer, with actual source receipts',async()=>{
 const order:string[]=[];
 vi.mocked(searchOfficial).mockImplementation(async()=>{order.push('search');return [{title:'公告',url:'https://example.org/news'}];});
 vi.mocked(fetchOfficial).mockImplementation(async()=>{order.push('read');return {title:'公告',url:'https://example.org/news',content:'正式发布于今日。'};});
 const result=await runPreflightConversation({...base,user:'查最新公告。'},async()=>({...none,publicSearchQuery:'最新公告 官方'}),async messages=>{order.push('answer');expect(JSON.stringify(messages)).toContain('正式发布于今日');return '公告已经发布。';});
 expect(order).toEqual(['search','read','answer']);expect(result.webSearchUsage).toEqual({toolUsage:1,pageUsage:1});expect(result.sources).toHaveLength(1);
});
it('reads independent searched pages concurrently and waits for both actual bodies',async()=>{
 const started:string[]=[];let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 vi.mocked(searchOfficial).mockResolvedValue([{title:'甲',url:'https://example.org/a'},{title:'乙',url:'https://example.org/b'}]);
 vi.mocked(fetchOfficial).mockImplementation(async(_key,url)=>{started.push(url);await gate;return {title:url,url,content:'取得正文'};});
 const answer=vi.fn(async()=> '依两页正文回答。');
 const work=runPreflightConversation(base,async()=>({...none,publicSearchQuery:'官方定义'}),answer);
 try {await vi.waitFor(()=>expect(started).toHaveLength(2),{timeout:150});expect(answer).not.toHaveBeenCalled();}
 finally {release();await work;}
 expect(answer).toHaveBeenCalledOnce();
});
it('keeps persona and current response rules in one complete leading system message',async()=>{
 const answer=vi.fn(async (messages:Parameters<PreflightAnswer>[0])=>{
  const previous=messages.findIndex(m=>m.content==='旧助手说法');
  expect(previous).toBeGreaterThan(0);
  expect(messages.filter(m=>m.role==='system')).toHaveLength(1);
  expect(messages[0].content).toContain('业务人设');expect(messages[0].content).toContain('actual_retrieval_receipts');
  expect(messages.at(-1)).toEqual({role:'user',content:'请按更正继续。'});return '按更正回答。';
 });
 await runPreflightConversation({...base,user:'请按更正继续。',history:[{role:'assistant',content:'旧助手说法'}]},async()=>none,answer);
});
it('does not answer from search summaries when no page body is available',async()=>{
 vi.mocked(searchOfficial).mockResolvedValue([{title:'摘要',url:'https://example.org/a',summary:'可能是这样'}]);
 vi.mocked(fetchOfficial).mockRejectedValue(new Error('network failed'));const answer=vi.fn();
 const result=await runPreflightConversation(base,async()=>({...none,publicSearchQuery:'公告'}),answer);
 expect(answer).not.toHaveBeenCalled();expect(result.sources).toEqual([]);expect(result.text).toContain('没有取得');
});
it('resolves a memory-dependent public search before speaking, without sending private history as query',async()=>{
 const memory=vi.fn(async()=>({status:'ok' as const,data:{city:'杭州',privateCode:'PRIVATE-DO-NOT-SEARCH'}}));let calls=0;
 vi.mocked(searchOfficial).mockResolvedValue([{title:'天气',url:'https://example.org/weather'}]);
 vi.mocked(fetchOfficial).mockResolvedValue({title:'天气',url:'https://example.org/weather',content:'杭州今日晴。'});
 await runPreflightConversation({...base,user:'查我住的城市今天天气',agent:{queryMemory:memory}},async input=>{
  if(++calls===1)return {...none,memoryQuery:'居住城市',searchAfterMemory:true};
  expect(input.memoryAvailable).toBe(false);expect(input.memoryResult?.status).toBe('ok');return {...none,publicSearchQuery:'杭州 今天天气'};
 },async()=> '今天晴。');
 expect(searchOfficial).toHaveBeenCalledWith('fixture','杭州 今天天气',5,expect.any(AbortSignal));expect(calls).toBe(2);
});
it('fails closed on malformed plans before any answer or tools',async()=>{
 const answer=vi.fn();await expect(runPreflightConversation(base,async()=>({ ...none,candidate:'draft'} as any),answer)).rejects.toThrow();expect(answer).not.toHaveBeenCalled();expect(searchOfficial).not.toHaveBeenCalled();
});
it('cancellation during planning prevents tool dispatch and final answer even if planner ignores cancellation',async()=>{
 const controller=new AbortController(),answer=vi.fn();let started!:()=>void;const ready=new Promise<void>(r=>started=r);
 const work=runPreflightConversation({...base,signal:controller.signal},()=>{started();return new Promise(()=>{});},answer);
 await ready;controller.abort();await expect(work).rejects.toMatchObject({name:'AbortError'});expect(answer).not.toHaveBeenCalled();expect(searchOfficial).not.toHaveBeenCalled();
});
it('preserves cancellation in the search receipt',async()=>{
 const controller=new AbortController(),result=vi.fn();
 vi.mocked(searchOfficial).mockImplementation(async()=>{controller.abort();throw new DOMException('stopped','AbortError');});
 await expect(runPreflightConversation({...base,signal:controller.signal,onSearchResult:result},async()=>({...none,publicSearchQuery:'今日公告'}),vi.fn())).rejects.toThrow();
 expect(result).toHaveBeenCalledWith(expect.objectContaining({started:true,failure:'cancelled'}));
});
