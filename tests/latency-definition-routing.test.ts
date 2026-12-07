import {afterEach,beforeEach,expect,it,vi} from 'vitest';
vi.mock('../server/deepseek-tools.js',()=>({searchOfficial:vi.fn(),fetchOfficial:vi.fn(),DeepSeekToolError:class extends Error{}}));
import {searchOfficial,fetchOfficial} from '../server/deepseek-tools.js';
import {runPreflightConversation,sourceAnchoredResponseLatency} from '../server/agent/preflight.js';
import {setPromptOverrideReader} from '../shared/prompt-runtime.js';
const user='请查一下 LiveKit 官方文档，说明语音响应延迟的定义。';
const page={url:'https://docs.livekit.io/testing/observability/data/',title:'Data',content:'e2e_latency | Time (in seconds) from when the user stopped speaking to when the agent began responding.'};
beforeEach(()=>{vi.resetAllMocks();vi.mocked(searchOfficial).mockResolvedValue([page]);vi.mocked(fetchOfficial).mockResolvedValue(page);});
afterEach(()=>vi.restoreAllMocks());
it.each(['clear','pending','custom','mixed'] as const)('keeps full generation for %s when direct extraction would cross its boundary',async mode=>{
 const current=mode==='mixed'?user+'然后再用三句话讲故事。':user;
 const restore=setPromptOverrideReader(id=>mode==='custom'&&id==='agent.preflight-grounded-format'?'自定义回答格式':undefined);
 try{
  const answer=vi.fn(async()=> '完整请求的回答。');
  const result=await runPreflightConversation({requested:'deepseek',system:'fixture',user:current,env:{DEEPSEEK_API_KEY:'fixture'},webSearch:true,currentUserSourceStatus:mode==='pending'?'pending':'clear'},async()=>({memoryQuery:null,publicSearchQuery:'LiveKit latency',searchAfterMemory:false}),answer);
  if(mode==='clear'){expect(answer).not.toHaveBeenCalled();expect(result.text).toContain('停止说话');expect(result.text.match(/。/gu)).toHaveLength(1);}
  else {expect(answer).toHaveBeenCalledOnce();expect(result.text).toBe('完整请求的回答。');}
 }finally{restore();}
});
it.each(['然后再讲故事','顺便列出例子','另外查天气','并讲一段故事'])('does not replace mixed requests containing %s',suffix=>{
 expect(sourceAnchoredResponseLatency(user+suffix,[page])).toBeUndefined();
});
it.each(['用英文回答。','列出三个优化建议。','举个例子。','\n只返回JSON。','\n以后我们都用英语。'])('falls back for every extra task or language/format instruction: %s',async suffix=>{
 const answer=vi.fn(async()=> '完整请求的回答。');
 const result=await runPreflightConversation({requested:'deepseek',system:'fixture',user:user+suffix,env:{DEEPSEEK_API_KEY:'fixture'},webSearch:true,currentUserSourceStatus:'clear'},async()=>({memoryQuery:null,publicSearchQuery:'LiveKit latency',searchAfterMemory:false}),answer);
 expect(answer).toHaveBeenCalledOnce();expect(result.text).toBe('完整请求的回答。');
});
it('reads a source with a defining body before mention-only references',async()=>{
 const trace={url:'https://docs.livekit.io/reference/agents/session-traces.md',title:'Session traces',content:'| **E2E** | Both | End-to-end response time, from when the user stops speaking to when the reply begins playing. This is the total, not a stage. |'};
 vi.mocked(searchOfficial).mockResolvedValue([{...page,url:'https://docs.livekit.io/reference/agents-js/metrics',content:'e2eLatency?: number;'},trace]);
 vi.mocked(fetchOfficial).mockImplementation(async(_key,url)=>url===trace.url?trace:{title:'Metrics',url,content:'e2eLatency?: number;'});
 const answer=vi.fn(async()=> 'fallback');
 const result=await runPreflightConversation({requested:'deepseek',system:'fixture',user,env:{DEEPSEEK_API_KEY:'fixture'},webSearch:true,currentUserSourceStatus:'clear'},async()=>({memoryQuery:null,publicSearchQuery:'LiveKit latency',searchAfterMemory:false}),answer);
 expect(vi.mocked(fetchOfficial).mock.calls[0][1]).toBe(trace.url);
 expect(answer).not.toHaveBeenCalled();expect(result.text).toContain('停止说话');
 expect(sourceAnchoredResponseLatency(user,[{...trace,content:'Incorrect old example: '+trace.content}])).toBeUndefined();
});
