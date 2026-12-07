import {describe,it,expect,vi} from 'vitest';
import {isAssistantProfileQuestion} from '../shared/memory-query-intent.js';
import {memoryQueryWorlds} from '../server/memory/query.js';
import {assessMemoryAdmission} from '../server/memory/admission.js';
import {parseSourceCompilation} from '../server/memory/source-compiler.js';
import {runAgentConversation} from '../server/agent/conversation.js';
const semantics={subject:'assistant',world:'fictional',category:'stable_fact',priority:'P2',lifecycle:'durable'};
describe('user-authored role belongings',()=>{
 it.each(['你戴上围巾了吗？','我给你的书还在吗？','你的雨伞是什么颜色？'])('routes natural object reference %s',q=>{
  expect(isAssistantProfileQuestion(q)).toBe(true);expect(memoryQueryWorlds(q)).toContain('fictional');
 });
 it.each(['假如你有一条围巾，你会怎么配？','翻译：你戴上围巾了吗？','围巾怎么清洗？','你有什么书推荐吗？'])('does not reinterpret unrelated request %s',q=>expect(isAssistantProfileQuestion(q)).toBe(false));
 it('retains a user-established role belonging without requiring a save formula',()=>{
  expect(assessMemoryAdmission({memory:'用户给语音陪伴助手准备了一条淡蓝色丝质围巾。',kind:'fact',evidence:['我给你准备了一条淡蓝色丝质围巾。'],semantics})).toMatchObject({allow:true,retention:'durable'});
 });
 it('keeps earlier user attribution with focal detail and never uses assistant guesses as proof',()=>{
  const before='去把我给你准备的围巾系好。',focus='其中一条是淡蓝色的丝质围巾，你要记住了。';
  const turns=[{id:1,role:'user' as const,sessionId:'s',content:before},{id:2,role:'assistant' as const,sessionId:'s',content:'还有一条红色羊毛围巾。'},{id:3,role:'user' as const,sessionId:'s',content:focus}];
  const claim={memory:'用户给语音陪伴助手准备的围巾中有一条淡蓝色丝质围巾。',kind:'fact',evidence:[before,focus],semantics};
  expect(parseSourceCompilation(JSON.stringify({claims:[claim],dispositions:[],questions:[]}),turns,[],focus).claims[0].evidence).toEqual([before,focus]);
  expect(()=>parseSourceCompilation(JSON.stringify({claims:[{...claim,evidence:['还有一条红色羊毛围巾。',focus]}],dispositions:[],questions:[]}),turns,[],focus)).toThrow('用户原话');
 });
 it('queries before answering natural usage, without claiming inventory proves current wear',async()=>{
  const memory=vi.fn().mockResolvedValue({status:'ok',data:{sources:[{memory:'语音陪伴助手有一条淡蓝色丝质围巾。'}]}});
  const model=vi.fn().mockImplementation(async(messages:any[])=>messages.some(m=>m.role==='tool')?{content:'你给我准备的淡蓝色丝质围巾我记得；是否已经系好还没有记录。'}:{content:'我不记得有什么围巾。'});
  const result=await runAgentConversation({requested:'deepseek',system:'',user:'你戴上围巾了吗？',webSearch:false,env:{},agent:{queryMemory:memory}},'deepseek',model);
  expect(memory).toHaveBeenCalledOnce();expect(memory.mock.calls[0][0]).toBe('你戴上围巾了吗？');
  expect(result.text).toContain('还没有记录');
  expect(model.mock.calls[0][0][0].content).toContain('物品存在');
 });
});

it('role inventory recall uses authoritative fictional records and never revives superseded cards',async()=>{
 const {queryMemories}=await import('../server/memory/query.js');
 const {deriveRecord,sourcesFor}=await import('../server/memory/evidence.js');
 const quote='我给你准备了一条淡蓝色丝质围巾。';
 const sources=sourcesFor([quote],[{id:1,role:'user',content:quote}]);
 const active=deriveRecord('new','语音陪伴助手有一条用户准备的淡蓝色丝质围巾。','fact',{...semantics,sources,evidenceStatus:'direct',status:'current'});
 const old=deriveRecord('old','语音陪伴助手有一条红色围巾。','fact',{...semantics,sources,evidenceStatus:'direct',status:'superseded'});
 const result=await queryMemories(undefined,'你戴上围巾了吗？',8,undefined,{new:active,old},{world:'fictional'});
 expect(result.sources.map(s=>s.id)).toEqual(['new']);
 expect(result.sources[0].subject).toBe('assistant');expect(result.sources[0].turnSources?.[0].role).toBe('user');
 expect(JSON.stringify(result)).not.toContain('已经戴上');
});
it('a pending transcript cannot supply missing attribution even beside a clean focal detail',()=>{
 const before='我给你准备了一条围巾。',focus='其中一条是淡蓝色丝质围巾，你要记住了。';
 const turns:any[]=[{id:1,role:'user',content:before,recognition:{status:'pending'}},{id:2,role:'user',content:focus}];
 const c={memory:'用户给语音陪伴助手准备了淡蓝色丝质围巾。',kind:'fact',evidence:[before,focus],semantics};
 expect(()=>parseSourceCompilation(JSON.stringify({claims:[c],dispositions:[],questions:[]}),turns,[],focus)).toThrow('用户原话');
});
