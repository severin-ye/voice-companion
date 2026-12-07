import {expect,it,vi} from 'vitest';
vi.mock('../server/deepseek-tools.js',()=>({deepseekJson:vi.fn(),streamDeepseekAnswer:vi.fn(),searchOfficial:vi.fn(),fetchOfficial:vi.fn(),DeepSeekToolError:class extends Error{}}));
import {deepseekJson,streamDeepseekAnswer,searchOfficial,fetchOfficial} from '../server/deepseek-tools.js';
import {openChatStream} from '../server/chat.js';
it('starts streaming only after planning and yields speech text while upstream answer is still running',async()=>{
 vi.mocked(deepseekJson).mockResolvedValue({choices:[{message:{tool_calls:[{function:{name:'plan_retrieval',arguments:JSON.stringify({memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false})}}]}}]});
 let release!:()=>void;const gate=new Promise<void>(r=>release=r);let started!:()=>void;const ready=new Promise<void>(r=>started=r);
 vi.mocked(streamDeepseekAnswer).mockImplementation(async(_url,_key,body,_signal,delta)=>{expect(body).not.toHaveProperty('tools');delta('用户，休息一会儿吧。');started();await gate;delta('我陪着。');return '用户，休息一会儿吧。我陪着。';});
 const stream=await openChatStream({requested:'deepseek',system:'人设',user:'今天累了',webSearch:true,agent:{queryMemory:vi.fn()},env:{DEEPSEEK_API_KEY:'fixture'},retrievalMode:'preflight'});
 await ready;const iterator=stream.deltas[Symbol.asyncIterator]();
 try {
  const first=await iterator.next();expect(first.done).toBe(false);expect(first.value).toContain('休息');
  expect(deepseekJson).toHaveBeenCalledOnce();const request=vi.mocked(deepseekJson).mock.calls[0][2] as any;
  expect(request.thinking).toEqual({type:'disabled'});expect(request.tools[0].function.name).toBe('plan_retrieval');expect(request.messages[1].content).not.toContain('candidate');
  expect(vi.mocked(streamDeepseekAnswer).mock.calls[0][2]).toHaveProperty('temperature',0.3);
 } finally {release();}
 while(!(await iterator.next()).done){}expect(streamDeepseekAnswer).toHaveBeenCalledOnce();expect(deepseekJson).toHaveBeenCalledOnce();
});

const followup = {requested:'deepseek' as const, system:'人设', user:'接着聊上一句。', webSearch:true,
 agent:{queryMemory:vi.fn()}, env:{DEEPSEEK_API_KEY:'fixture'}, retrievalMode:'preflight' as const};
it('can compare a configured answer model while keeping the same flash planner and source gates',async()=>{
 vi.resetAllMocks();
 vi.mocked(deepseekJson).mockResolvedValue({choices:[{message:{tool_calls:[{function:{name:'plan_retrieval',arguments:'{"memoryQuery":null,"publicSearchQuery":null,"searchAfterMemory":false}'}}]}}]});
 vi.mocked(streamDeepseekAnswer).mockImplementation(async(_url,_key,_body,_signal,emit)=>{emit('按来源回答。');return '按来源回答。';});
 const stream=await openChatStream({...followup,env:{...followup.env,SUMOER_REPLY_MODEL:'deepseek-v4-pro'}});
 let text='';for await(const delta of stream.deltas)text+=delta;
 expect(text).toBe('按来源回答。');
 expect(vi.mocked(deepseekJson).mock.calls[0][2]).toHaveProperty('model','deepseek-flash');
 expect(vi.mocked(streamDeepseekAnswer).mock.calls[0][2]).toHaveProperty('model','deepseek-v4-pro');
});
const toolCall = (args:string) => ({choices:[{finish_reason:'tool_calls',message:{tool_calls:[
 {function:{name:'plan_retrieval',arguments:args}},
]}}]});
const malformed = toolCall('{"memoryQuery": 用户的评价, "publicSearchQuery": null, "searchAfterMemory": false}');
const valid = {choices:[{message:{content:JSON.stringify({memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false})}}]};
async function spokenText() {
 const stream=await openChatStream(followup);
 let text='';
 for await(const delta of stream.deltas) text+=delta;
 return text;
}
it('replans a malformed tool argument before streaming a normal follow-up',async()=>{
 vi.resetAllMocks();
 vi.mocked(deepseekJson).mockResolvedValueOnce(malformed).mockResolvedValueOnce(valid);
 vi.mocked(streamDeepseekAnswer).mockImplementationOnce(async(_url,_key,_body,_signal,delta)=>{
  delta('我在听。');delta('你接着说。');return '我在听。你接着说。';
 });
 expect(await spokenText()).toBe('我在听。你接着说。');
 expect(deepseekJson).toHaveBeenCalledTimes(2);
 const retry = vi.mocked(deepseekJson).mock.calls[1][2];
 expect(retry).toHaveProperty('response_format',{type:'json_object'});
 expect(retry).not.toHaveProperty('tool_choice');
 expect(followup.agent.queryMemory).not.toHaveBeenCalled();
});
it('voices a failed plan after one retry without executing malformed queries',async()=>{
 vi.resetAllMocks();
 vi.mocked(deepseekJson).mockResolvedValueOnce(malformed).mockResolvedValueOnce({choices:[{message:{content:'   '}}]});
 vi.mocked(streamDeepseekAnswer).mockImplementationOnce(async(_url,_key,_body,_signal,delta)=>{delta('不能播出的预生成草稿');return '不能播出的预生成草稿';});
 const spoken=await spokenText();expect(spoken).toContain('再说一次');expect(spoken).not.toContain('草稿');
 expect(deepseekJson).toHaveBeenCalledTimes(2);
 expect(followup.agent.queryMemory).not.toHaveBeenCalled();
 expect(streamDeepseekAnswer).toHaveBeenCalledOnce();
 expect(vi.mocked(streamDeepseekAnswer).mock.calls[0][3].aborted).toBe(true);
});

it('does not publish an already completed upstream answer before planning accepts it',async()=>{
 vi.resetAllMocks();
 let accept!:(value:any)=>void;const plan=new Promise<any>(resolve=>accept=resolve);
 let generated!:()=>void;const ready=new Promise<void>(resolve=>generated=resolve);
 vi.mocked(deepseekJson).mockImplementationOnce(()=>plan);
 vi.mocked(streamDeepseekAnswer).mockImplementationOnce(async(_url,_key,body,_signal,delta)=>{
  expect(body).not.toHaveProperty('tools');delta('用户，先歇一会儿。');generated();return '用户，先歇一会儿。';
 });
 const stream=await openChatStream(followup),iterator=stream.deltas[Symbol.asyncIterator]();
 const received=vi.fn();const first=iterator.next().then(value=>{received(value);return value;});
 await ready;await new Promise(resolve=>setTimeout(resolve,0));expect(received).not.toHaveBeenCalled();
 accept(toolCall(JSON.stringify({memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false})));
 expect((await first).value).toBe('用户，先歇一会儿。');expect((await iterator.next()).done).toBe(true);
 expect(streamDeepseekAnswer).toHaveBeenCalledOnce();expect(stream.metadata.sources).toEqual([]);
});

it('discards speculative speech and publishes only the sourced answer with matching metadata',async()=>{
 vi.resetAllMocks();
 vi.mocked(deepseekJson).mockResolvedValueOnce(toolCall(JSON.stringify({memoryQuery:null,publicSearchQuery:'公告',searchAfterMemory:false})));
 vi.mocked(searchOfficial).mockResolvedValue([{title:'正式公告',url:'https://example.org/notice'}]);
 vi.mocked(fetchOfficial).mockResolvedValue({title:'正式公告',url:'https://example.org/notice',content:'今日正式发布。'});
 vi.mocked(streamDeepseekAnswer)
  .mockImplementationOnce(async(_url,_key,_body,_signal,delta)=>{delta('尚未查证的草稿');return '尚未查证的草稿';})
  .mockImplementationOnce(async(_url,_key,body,_signal,delta)=>{
   expect(JSON.stringify(body)).toContain('今日正式发布。');expect(body).not.toHaveProperty('tools');
   delta('公告今日正式发布。');return '公告今日正式发布。';
  });
 const stream=await openChatStream({...followup,user:'查公告。'});let spoken='';for await(const delta of stream.deltas)spoken+=delta;
 expect(spoken).toBe('公告今日正式发布。');expect(streamDeepseekAnswer).toHaveBeenCalledTimes(2);
 expect(vi.mocked(streamDeepseekAnswer).mock.calls[0][3].aborted).toBe(true);
 expect(stream.metadata.sources).toEqual([{title:'正式公告',url:'https://example.org/notice'}]);
 expect(stream.metadata.webSearchUsage).toEqual({toolUsage:1,pageUsage:1});
});
