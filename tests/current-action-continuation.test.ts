import {afterEach,expect,it,vi} from 'vitest';
import {completeChat,completedActionSources,filterClosedCollectionContinuation,isCurrentAssistantPreferenceCorrection} from '../server/chat.js';
import {setPromptOverrideReader} from '../shared/prompt-runtime.js';
afterEach(()=>vi.unstubAllGlobals());

it('recognizes the actual current user placement, not an instruction, future, question or hypothetical',()=>{
 const text='我把盒子放上架子，给你留出桌边的位置，接着往下写。';
 expect(completedActionSources(text)).toContain(text);
 for(const text of ['请把盒子放上架子，接着往下写。','我准备把盒子放上架子，接着往下写。','如果天晴，我把盒子放上架子，接着往下写。','我把盒子放上架子了吗？'])expect(completedActionSources(text)).toEqual([]);
});
it('does not redo the current user placement as a new assistant action',()=>{
 const user='我把盒子放上架子，给你留出桌边的位置，接着往下写。';
 expect(filterClosedCollectionContinuation(user,[], '<action>我把盒子放上架子，回身把桌边空出来</action>我望向窗边的新动静。')).toBe('我望向窗边的新动静。');
 for(const text of ['用户把盒子放上架子了。我笑了笑。','我把盒子放到桌上。我打开窗。','如果我把盒子放上架子，就能腾出位置。'])
  expect(filterClosedCollectionContinuation(user,[],text)).toBeUndefined();
 expect(filterClosedCollectionContinuation(user,[],'不是我把盒子放上架子，是用户放的。我笑了笑。')).toBeUndefined();
 expect(filterClosedCollectionContinuation(user,[],'并非是我把盒子放上架子，是用户放的。我笑了笑。')).toBeUndefined();
 expect(filterClosedCollectionContinuation(user,[],'不是由我把盒子放上架子，是用户放的。我笑了笑。')).toBeUndefined();
 expect(completedActionSources('我把盒子放上架子，是明天的计划，接着往下写。')).toEqual([]);
 expect(filterClosedCollectionContinuation('继续写。',[{role:'user',content:'我把盒子放上架子，是明天的计划。'}],
  '我把盒子放上架子。我笑了笑。')).toBeUndefined();
 for(const description of ['是接下来要做的事','是午饭后的安排','只是准备中的想法'])expect(completedActionSources('我把盒子放上架子，'+description+'，接着往下写。')).toEqual([]);
});
it('only bypasses planning for a pure correction about the assistant current opinion',()=>{
 expect(isCurrentAssistantPreferenceCorrection('我问的是你喜欢喝什么茶，不是我喜欢什么茶。')).toBe(true);
 expect(isCurrentAssistantPreferenceCorrection('我问的是你喜欢喝什么茶不是我喜欢什么茶。')).toBe(true);
 expect(isCurrentAssistantPreferenceCorrection('我问的是你喜欢喝什么茶？不是我喜欢什么茶。')).toBe(true);
 for(const user of ['我问的是你以前喜欢喝什么茶，不是我喜欢什么茶。','我问的是你的家乡，不是我的家乡。','我问的是你喜欢喝什么茶，不是我喜欢什么茶，然后查天气。','翻译“我问的是你喜不喜欢，不是我喜不喜欢”。'])
  expect(isCurrentAssistantPreferenceCorrection(user)).toBe(false);
});
it('keeps persona and skips the needless planner/recall for a present role preference correction',async()=>{
 const bodies:any[]=[];vi.stubGlobal('fetch',vi.fn(async(_url:unknown,options:RequestInit)=>{
  bodies.push(JSON.parse(options.body as string));
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:'我偏爱清淡的茶香。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
 }));
 const result=await completeChat({requested:'deepseek',system:'完整既有设定',user:'我问的是你喜欢喝什么茶？不是我喜欢什么茶。',env:{DEEPSEEK_API_KEY:'fixture'},retrievalMode:'preflight',groundedReply:true});
 expect(result.text).toContain('清淡');expect(bodies).toHaveLength(1);expect(bodies[0].messages[0].content).toContain('完整既有设定');
});
it('respects saved planner policy overrides',async()=>{
 const restore=setPromptOverrideReader(id=>id==='agent.preflight-plan'?'自定义查询策略':undefined);
 const bodies:any[]=[];vi.stubGlobal('fetch',vi.fn(async(_url:unknown,options:RequestInit)=>{
  const body=JSON.parse(options.body as string);bodies.push(body);
  if(body.tools)return Response.json({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{function:{name:'plan_retrieval',arguments:'{"memoryQuery":null,"publicSearchQuery":null,"searchAfterMemory":false}'}}]}}]});
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:'我喜欢清茶。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
 }));
 try{await completeChat({requested:'deepseek',system:'既有设定',user:'我问的是你喜欢喝什么茶，不是我喜欢什么茶。',env:{DEEPSEEK_API_KEY:'fixture'},retrievalMode:'preflight',groundedReply:true});expect(bodies.some(body=>body.tools)).toBe(true);}finally{restore();}
});
