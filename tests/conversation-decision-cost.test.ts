import {afterEach,expect,it,vi} from 'vitest';
import {runAgentConversation} from '../server/agent/conversation.js';
import {openChatStream} from '../server/chat.js';
import {setUsageLedger} from '../server/usage.js';
import {setPromptOverrideReader} from '../shared/prompt-runtime.js';
import {conversationHistory} from '../server/conversation-context.js';
afterEach(()=>{vi.restoreAllMocks();setUsageLedger(undefined)});
const call=(name:string,args:object)=>({tool_calls:[{id:'d',type:'function' as const,function:{name,arguments:JSON.stringify(args)}}]});
it('does not project an already prepared interrupted conversation a second time',async()=>{
 const history=conversationHistory([{id:1,sessionId:'s',createdAt:'now',role:'assistant',content:'前句。后句。',playback:{interrupted:true,incomplete:true,spokenPrefix:'前句。',modelTextOffset:3}}]);
 const model=vi.fn().mockImplementation(async(messages,tools)=>{
  if(tools[0]?.function.name==='resolve_conversation_obligations'){
   expect(JSON.parse(messages[1].content).history[0].content).toBe(history[0].content);
   return call('resolve_conversation_obligations',{memory:{required:false},search:{action:'answer'}});
  }
  return {content:'继续聊。'};
 });
 await runAgentConversation({requested:'deepseek',system:'',user:'继续聊',history,webSearch:true,env:{},agent:{queryMemory:vi.fn()}},'deepseek',model);
});
it('checks normal history chat once with complete semantic history and without storage metadata',async()=>{
 const history=Array.from({length:10},(_,i)=>({id:i,sessionId:'private-session',createdAt:'timestamp',role:'user' as const,content:`turn ${i}`}));
 const memory=vi.fn();
 const model=vi.fn().mockImplementation(async(messages,tools)=>{
  if(tools[0]?.function.name==='resolve_conversation_obligations'){
   const body=JSON.parse(messages[1].content);expect(body.history).toEqual(history.map(({role,content})=>({role,content})));
   return call('resolve_conversation_obligations',{memory:{required:false},search:{action:'answer'}});
  }
  return {content:'你好。'};
 });
 const result=await runAgentConversation({requested:'deepseek',system:'',user:'你好',history,webSearch:true,env:{},agent:{queryMemory:memory}},'deepseek',model);
 expect(result.text).toBe('你好。');expect(model).toHaveBeenCalledTimes(2);expect(memory).not.toHaveBeenCalled();
});
it('recalls private context first and checks a changed candidate before public search',async()=>{
 const fetch=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({results:[{title:'Public source',url:'https://example.com/news',content:'News'}]})));
 const events:string[]=[];const memory=vi.fn(async()=>{events.push('recall');return {status:'ok' as const,data:['私人校名']}});
 const model=vi.fn().mockImplementation(async(messages,tools)=>{
  if(tools[0]?.function.name==='resolve_conversation_obligations'){events.push('combined');return call('resolve_conversation_obligations',{memory:{required:true,query:'我的校名'},search:{action:'answer'}})}
  if(tools[0]?.function.name==='resolve_search_obligation'){events.push('search-check');expect(JSON.parse(messages[1].content).candidate).toBe('现在去查公开资料。');return call('resolve_search_obligation',{action:'search',query:'public university news'});}
  return {content:messages.some((m:any)=>m.role==='tool')?'现在去查公开资料。':'还要核对。'};
 });
 const result=await runAgentConversation({requested:'deepseek',system:'',user:'它的公开新闻呢',history:[{role:'user',content:'我们刚才谈我的大学。'}],webSearch:true,env:{DEEPSEEK_API_KEY:'stub'},agent:{queryMemory:memory}},'deepseek',model);
 fetch.mockRestore();
 expect(events).toEqual(['combined','recall','search-check']);expect(memory).toHaveBeenCalledOnce();expect(result.search?.toolUsage).toBe(1);expect(result.search?.query).toBe('public university news');
});
it('retains pending ASR and interrupted delivery meaning and legacy prompt overrides',async()=>{
 const restore=setPromptOverrideReader(id=>id==='agent.conversation.03'?'CUSTOM RECALL POLICY':id==='agent.conversation.06'?'CUSTOM SEARCH POLICY':undefined);
 try{
 const model=vi.fn().mockImplementation(async(messages,tools)=>{
  if(tools[0]?.function.name==='resolve_conversation_obligations'){
   expect(messages[0].content).toContain('CUSTOM RECALL POLICY');expect(messages[0].content).toContain('CUSTOM SEARCH POLICY');
   const body=JSON.parse(messages[1].content);expect(body.history[0].content).toContain('语音识别待核');expect(body.history[1].content).toContain('未播给用户');expect(body.history[1].content).toContain('未听到后缀');expect(JSON.stringify(body)).not.toContain('spokenPrefix');
   return call('resolve_conversation_obligations',{memory:{required:false},search:{action:'answer'}});
  }return {content:'明白。'};
 });
 const history=[{role:'user',content:'不确定校名',recognition:{id:'r',status:'pending'}},{role:'assistant',content:'已听到。未听到后缀',playback:{interrupted:true,incomplete:true,spokenPrefix:'已听到。',modelTextOffset:4}}] as any;
 await runAgentConversation({requested:'deepseek',system:'',user:'继续聊',history,webSearch:true,env:{},agent:{queryMemory:vi.fn()}},'deepseek',model);
 }finally{restore()}
});
it.each([{}, {memory:{required:false}}, {memory:{required:false},search:{action:'search'}}, {memory:{required:false},search:{action:'answer'},extra:true}])('fails closed for invalid combined plan %j',async plan=>{
 const memory=vi.fn();const model=vi.fn().mockImplementation(async(_m,tools)=>tools[0]?.function.name==='resolve_conversation_obligations'?call('resolve_conversation_obligations',plan):{content:'马上搜索。'});
 await expect(runAgentConversation({requested:'deepseek',system:'',user:'接着说',history:[{role:'user',content:'背景'}],webSearch:true,env:{},agent:{queryMemory:memory}},'deepseek',model)).rejects.toThrow('无效计划');
 expect(model).toHaveBeenCalledTimes(2);expect(memory).not.toHaveBeenCalled();
});
it('rejects empty combined output without retry or visible promise',async()=>{
 const model=vi.fn().mockResolvedValueOnce({content:'马上搜索。'}).mockResolvedValueOnce({content:''});
 await expect(runAgentConversation({requested:'deepseek',system:'',user:'接着说',history:[{role:'user',content:'背景'}],webSearch:true,env:{},agent:{queryMemory:vi.fn()}},'deepseek',model)).rejects.toThrow('有效决策');expect(model).toHaveBeenCalledTimes(2);
});
it('uses only a search check if the candidate already queried memory naturally',async()=>{
 const model=vi.fn().mockImplementation(async(messages,tools)=>{
 if(tools[0]?.function.name==='resolve_search_obligation')return call('resolve_search_obligation',{action:'answer'});
 return messages.some((m:any)=>m.role==='tool')?{content:'查到记录。'}:call('query_memory',{query:'上下文',topK:3});
 });
 await runAgentConversation({requested:'deepseek',system:'',user:'继续聊',history:[{role:'user',content:'背景'}],webSearch:true,env:{},agent:{queryMemory:vi.fn().mockResolvedValue({status:'ok',data:[]})}},'deepseek',model);
 expect(model).toHaveBeenCalledTimes(3);expect(model.mock.calls.map(c=>c[1][0]?.function.name).filter(n=>n?.startsWith('resolve'))).toEqual(['resolve_search_obligation']);
});

it('forces the combined schema through transport and records exactly one combined decision charge',async()=>{
 const stages:string[]=[];setUsageLedger({start:(_id:string,input:any)=>stages.push(input.stage),finish:vi.fn()} as any);
 const fetch=vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,init)=>{
  const body=JSON.parse(String(init?.body));const name=body.tools?.[0]?.function.name;
  if(name==='resolve_conversation_obligations'){
   expect(body.tool_choice).toEqual({type:'function',function:{name}});expect(body.thinking).toEqual({type:'disabled'});
   expect(body.tools[0].function.parameters.required).toEqual(['memory','search']);
   return new Response(JSON.stringify({choices:[{message:call(name,{memory:{required:false},search:{action:'answer'}})}]}));
  }
  return new Response(JSON.stringify({choices:[{message:{content:'你好。'}}]}));
 });
 const stream=await openChatStream({requested:'deepseek',system:'',user:'接着聊',history:[{role:'user',content:'背景'}],webSearch:true,env:{DEEPSEEK_API_KEY:'stub'},agent:{queryMemory:vi.fn()}});
 let text='';for await(const delta of stream.deltas)text+=delta;
 expect(text).toBe('你好。');expect(fetch).toHaveBeenCalledTimes(2);expect(stages).toEqual(['conversation.reply','conversation.obligations']);
});
