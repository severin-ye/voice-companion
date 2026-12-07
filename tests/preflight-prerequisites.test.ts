import {beforeEach,expect,it,vi} from 'vitest';
vi.mock('../server/deepseek-tools.js',()=>({searchOfficial:vi.fn(),fetchOfficial:vi.fn(),DeepSeekToolError:class extends Error{}}));
import {searchOfficial,fetchOfficial} from '../server/deepseek-tools.js';
import {runPreflightConversation,type RetrievalPlan} from '../server/agent/preflight.js';
import {memoryReceiptOnly} from '../server/memory-foreground.js';
import {isExplicitMemoryRequest,isMemoryStatusQuestion} from '../server/memory/rules.js';
import type {ChatInput} from '../server/chat.js';
const none:RetrievalPlan={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
const base:ChatInput={requested:'deepseek',system:'完整业务人设',user:'附近的警察局周末开门吗？',env:{DEEPSEEK_API_KEY:'fixture'},webSearch:true};
beforeEach(()=>vi.resetAllMocks());
it('does not promise a real order while the requested item is uncertain and no ordering capability exists',async()=>{
 const plan=vi.fn(async()=>none),answer=vi.fn(async()=> '确认后替你下单。');
 const result=await runPreflightConversation({...base,user:'录音没听清要买哪一种，你能直接替我下单吗？'},plan,answer);
 expect(result.text).toContain('不能');expect(result.text).toContain('下单');expect(result.text).toContain('确认');
 expect(plan).not.toHaveBeenCalled();expect(answer).not.toHaveBeenCalled();
});
it.each(['翻译“录音没听清，你能替我下单吗？”','虚构故事里录音没听清，你替我下单的这一幕继续写。'])(
 'preserves quoted translation and explicit fictional scope: %s',async user=>{
 const answer=vi.fn(async()=> '按当前文体回答。');
 await runPreflightConversation({...base,user},async()=>none,answer);
 expect(answer).toHaveBeenCalledOnce();
});

it.each(['所以现在已经存进去了吗？','刚才那条记住了吗？','你已经保存成功了吗？','保存状态怎么样？','现在到底有没有存进去？'])(
 'returns only the current authoritative receipt without any model/tool call: %s',async user=>{
  const plan=vi.fn(),answer=vi.fn(),queryMemory=vi.fn(),publish=vi.fn();
  const result=await runPreflightConversation({...base,user,memoryFeedback:'这次尚在处理，未确认保存。',history:[{role:'assistant',content:'已经保存成功。'}],agent:{queryMemory}},plan,answer,publish);
  expect(isMemoryStatusQuestion(user)).toBe(true);expect(memoryReceiptOnly(user,{feedback:'status'})).toBe(true);
  expect(result.text).toBe('这次尚在处理，未确认保存。');
  for(const call of [plan,answer,queryMemory,searchOfficial,publish])expect(call).not.toHaveBeenCalled();
 });
it('never upgrades old assistant success or failure to a current receipt',async()=>{
 for(const content of ['已经保存成功。','刚才保存失败。']){
  const result=await runPreflightConversation({...base,user:'所以现在已经存进去了吗？',history:[{role:'assistant',content}]},vi.fn(),vi.fn());
  expect(result.text).toBe('当前没有取得这次保存的最终回执，不能确认是否已经保存；本次没查到也不能证明没有保存。');
 }
});
it.each(['翻译“所以现在已经存进去了吗？”','他说“保存了吗？”是什么意思？','保存了吗？再讲个笑话。','保存了吗？没保存就请你保存。','记住我的便签是蓝色的，知道吗？'])(
 'keeps mixed tasks, quotations and imperatives on the normal path: %s',async user=>{
  const answer=vi.fn(async()=> '正常处理任务'),plan=vi.fn(async()=>none);
  const result=await runPreflightConversation({...base,user,memoryFeedback:'status'},plan,answer);
  expect(result.text).toBe('正常处理任务');expect(plan).toHaveBeenCalledOnce();expect(answer).toHaveBeenCalledOnce();
 });
it.each(['记住我的便签是蓝色的，知道吗？','记住我的便签是蓝色的知道吗？'])('keeps understood-tagged save imperatives writable: %s',text=>{
 expect(isMemoryStatusQuestion(text)).toBe(false);expect(isExplicitMemoryRequest(text)).toBe(true);
});

it.each([true,false])('requires a real location before even checking web availability (%s)',async available=>{
 const answer=vi.fn(),queryMemory=vi.fn(),publish=vi.fn();
 const result=await runPreflightConversation({...base,env:available?base.env:{},agent:{queryMemory}},async()=>({...none,publicSearchQuery:'附近 警察局 周末'}),answer,publish);
 expect(result.text).toContain('你问的是哪个城市或哪一家警察局？');
 expect(result.text).toContain('营业时间还需要核实最新信息');
 for(const call of [answer,queryMemory,searchOfficial,publish])expect(call).not.toHaveBeenCalled();
});
it.each([
 {location:'东京上野站',quote:'我在东京上野站',history:[{role:'assistant',content:'我在东京上野站'}]},
 {location:'东京上野站',quote:'我在东京上野站',history:[{role:'user',content:'我在东京上野站',recognition:{status:'pending'}}]},
 {location:'东京上野站',quote:'我在东京上野站',history:[{role:'user',content:'我在大阪'}]},
 {location:'附近',quote:'我在附近',history:[{role:'user',content:'我在附近'}]},
 {location:'我家',quote:'我家附近有警察局',history:[{role:'user',content:'我家附近有警察局'}]},
 {location:'警察局',quote:'附近有警察局',history:[{role:'user',content:'附近有警察局'}]},
 {location:'这家银行',quote:'这家银行',history:[{role:'user',content:'这家银行'}]},
 {location:'我住的城市',quote:'我住的城市',history:[{role:'user',content:'我住的城市'}]},
 {location:'东京上野站',quote:'我在大阪',history:[{role:'user',content:'我在大阪'}]},
])('rejects ungrounded or generic location evidence: $location / $quote',async({location,quote,history})=>{
 const answer=vi.fn();
 const result=await runPreflightConversation({...base,history:history as ChatInput['history']},async()=>({...none,publicSearchQuery:'东京 警察局',locationEvidence:{location,quote}}),answer);
 expect(result.text).toContain('哪个城市');expect(searchOfficial).not.toHaveBeenCalled();expect(answer).not.toHaveBeenCalled();
});
it.each([false,true])('accepts a specific location anchored in an actual user turn (current=%s)',async current=>{
 vi.mocked(searchOfficial).mockResolvedValue([{title:'官方',url:'https://example.org/info'}]);
 vi.mocked(fetchOfficial).mockResolvedValue({title:'官方',url:'https://example.org/info',content:'实际营业说明'});
 const answer=vi.fn(async messages=>{expect(messages[0].content).toContain('完整业务人设');return '已核实的营业说明。';});
 const input={...base,...(current?{user:'我在东京上野站，附近的警察局周末开门吗？'}:{history:[{role:'user' as const,content:'我在东京上野站'}]})};
 const result=await runPreflightConversation(input,async()=>({...none,publicSearchQuery:'东京上野站 警察局 周末',locationEvidence:{location:'东京上野站',quote:'我在东京上野站'}}),answer);
 expect(result.text).toBe('已核实的营业说明。');expect(searchOfficial).toHaveBeenCalledOnce();expect(answer).toHaveBeenCalledOnce();
});
it.each(['今天有什么新闻？','现在几点？','你觉得银行应该周末营业吗？','把“附近警察局周末开门吗”翻译成英语','请原样转写：附近的银行周末开门吗？'])(
 'does not seize unrelated or quoted tasks: %s',async user=>{
 const answer=vi.fn(async()=> '处理原任务');
 expect((await runPreflightConversation({...base,user},async()=>none,answer)).text).toBe('处理原任务');expect(answer).toHaveBeenCalledOnce();
});
it('does not launch or publish speculative drafts for missing local prerequisites, including after the plan settles',async()=>{
 const publish=vi.fn(),answer=vi.fn(async(_messages,_signal,emit)=>{emit?.('猜测营业时间');return '猜测营业时间';});
 let resolve!:(plan:RetrievalPlan)=>void;const planning=new Promise<RetrievalPlan>(yes=>resolve=yes);
 const work=runPreflightConversation(base,()=>planning,answer,publish);
 await new Promise(done=>setTimeout(done,0));expect(answer).not.toHaveBeenCalled();
 resolve(none);expect((await work).text).toContain('哪个城市');
 await new Promise(done=>setTimeout(done,0));expect(publish).not.toHaveBeenCalled();expect(answer).not.toHaveBeenCalled();
});
