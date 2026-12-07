import {afterEach,expect,it,vi} from 'vitest';
import {completeChat,completedActionSources,completionReplyUnits,selectedCompletionReply} from '../server/chat.js';
const history=[{role:'user' as const,content:'这是虚构日常，这个整理动作已经完成。'}];
afterEach(()=>vi.unstubAllGlobals());
it('uses actual user completion including the current turn, never assistant, pending or quoted assertions',()=>{
 expect(completedActionSources(history[0].content)).toEqual([history[0].content]);
 expect(completedActionSources('接着写',history)).toEqual([history[0].content]);
 expect(completedActionSources('接着写',[{role:'assistant',content:history[0].content}])).toEqual([]);
 expect(completedActionSources('接着写',[{role:'user',content:'[语音识别待核，不能视为已确认原话]\n'+history[0].content}])).toEqual([]);
 expect(completedActionSources('假设这个动作已经完成。')).toEqual([]);
 expect(completedActionSources('“这个动作已经完成”是什么意思')).toEqual([]);
 expect(completedActionSources('逐字朗读这段。',history)).toEqual([]);
});
it('selects existing complete units without generating a replacement or dangling action tags',()=>{
 const units=completionReplyUnits('<action>我又收起原来的物件</action>这批还等处理。我坐下来歇一歇。')!;
 expect(units).toHaveLength(3);expect(selectedCompletionReply(units,{reopens:true,keep:[2]})).toBe('我坐下来歇一歇。');
 expect(selectedCompletionReply(units,{reopens:false,keep:[0,1,2]})).toContain('<action>');
 expect(completionReplyUnits('请保留“句内标点。”这段原文。')).toBeUndefined();
});
it.each([{reopens:true,keep:[0,0]},{reopens:false,keep:[0]},{reopens:true,keep:[3]},{reopens:true,keep:[1,0]}])('rejects inconsistent or invented selection: %j',value=>{
 expect(()=>selectedCompletionReply([{kind:'speech',text:'一。'},{kind:'speech',text:'二。'}],value)).toThrow();
});
it('rejects a known violation that retains everything or removes all substantive content',()=>{
 const units=[{kind:'speech' as const,text:'旧动作。'}];
 expect(()=>selectedCompletionReply(units,{reopens:true,keep:[0]})).toThrow();expect(()=>selectedCompletionReply(units,{reopens:true,keep:[]})).toThrow();
});
it('uses one bounded source-only selector and emits only selected source text',async()=>{
 const bodies:any[]=[];vi.stubGlobal('fetch',vi.fn(async(_url:unknown,options:RequestInit)=>{
  const body=JSON.parse(options.body as string);bodies.push(body);
  if(bodies.length===1)return new Response('data: '+JSON.stringify({choices:[{delta:{content:'<action>我又收起原来的物件</action>这批还等处理。我坐下来歇一歇。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  return Response.json({choices:[{finish_reason:'stop',message:{content:'{"reopens":true,"keep":[2]}'}}],usage:{prompt_tokens:10,completion_tokens:8,total_tokens:18}});
 }));
 const result=await completeChat({requested:'deepseek',system:'私密完整设定不发给selector',user:'接着往下写。',history,env:{DEEPSEEK_API_KEY:'fixture'},retrievalMode:'preflight',groundedReply:true,preflightPlanner:()=>async()=>({memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false})});
 expect(result.text).toBe('我坐下来歇一歇。');expect(bodies).toHaveLength(2);expect(bodies[1].thinking).toEqual({type:'disabled'});
 expect(JSON.stringify(bodies[1])).not.toContain('私密完整设定');const data=JSON.parse(bodies[1].messages[1].content);expect(data.completedSources).toEqual([history[0].content]);expect(data.units).toHaveLength(3);
});
it('passes source-exact current progress to the selector without inventing placement or actors',async()=>{
 const bodies:any[]=[];vi.stubGlobal('fetch',vi.fn(async(_url:unknown,options:RequestInit)=>{
  bodies.push(JSON.parse(options.body as string));
  if(bodies.length===1)return new Response('data: '+JSON.stringify({choices:[{delta:{content:'先把茶具温热，再按茶叶是否已经入壶决定是否投茶。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  return Response.json({choices:[{finish_reason:'stop',message:{content:'{"reopens":false,"keep":[0]}'}}],usage:{prompt_tokens:10,completion_tokens:8,total_tokens:18}});
 }));
 const user='水已经烧好了，茶叶也放好了，请从下一步接着说。';
 const result=await completeChat({requested:'deepseek',system:'私密完整设定不发给selector',user,history:[],env:{DEEPSEEK_API_KEY:'fixture'},retrievalMode:'preflight',groundedReply:true,preflightPlanner:()=>async()=>({memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false})});
 expect(result.text).toContain('茶具温热');expect(bodies).toHaveLength(2);
 const data=JSON.parse(bodies[1].messages[1].content),contract=data.current_turn_contract;
 expect(contract.task_kind).toBe('give_next_action_after_current_state');
 expect(contract.completed_clauses.map((clause:any)=>clause.quote)).toEqual(['水已经烧好了','茶叶也放好了']);
 for(const clause of contract.completed_clauses){expect(clause.actor).toBe('unknown');expect(contract.sources[clause.sourceIndex].text.slice(clause.start,clause.end)).toBe(clause.quote);}
 expect(JSON.stringify(data)).not.toContain('已入壶');expect(JSON.stringify(bodies[1])).not.toContain('私密完整设定');
});
it('does not retry strict generation after a selector confirms no acceptable continuation',async()=>{
 const requests:any[]=[];vi.stubGlobal('fetch',vi.fn(async(_url:unknown,options:RequestInit)=>{
  requests.push(JSON.parse(options.body as string));
  if(requests.length===1)return Response.json({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{type:'function',function:{name:'present_reply',arguments:'{"sentence_1":"又做了一遍旧动作。"}'}}]}}],usage:{prompt_tokens:10,completion_tokens:8,total_tokens:18}});
  return Response.json({choices:[{finish_reason:'stop',message:{content:'{"reopens":true,"keep":[]}'}}],usage:{prompt_tokens:10,completion_tokens:8,total_tokens:18}});
 }));
 await expect(completeChat({requested:'deepseek',system:'既有设定',user:'用一句话继续写。',history,env:{DEEPSEEK_API_KEY:'fixture'},retrievalMode:'preflight',groundedReply:true,preflightPlanner:()=>async()=>({memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false})})).rejects.toThrow('未能保留');
 expect(requests).toHaveLength(2);
});
