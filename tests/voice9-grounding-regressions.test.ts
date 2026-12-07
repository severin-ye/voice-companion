import {expect,it,vi,afterEach} from 'vitest';
import {completeChat,completedActionSources,missingPuzzlePrelude} from '../server/chat.js';
import {sourceAnchoredResponseLatency,responseLatencySearchQuery} from '../server/agent/preflight.js';
import {guardMemoryAcknowledgements} from '../shared/memory-ack.js';
afterEach(()=>vi.unstubAllGlobals());
it('resolves the immediately preceding user puzzle topic without skipping another topic or pending speech',()=>{
 expect(missingPuzzlePrelude('我是问这道题第一步怎么试。',[{role:'user',content:'假设你在解一道数独。'}])).toContain('未见具体盘面');
 expect(missingPuzzlePrelude('这道题第一步怎么试。',[{role:'assistant',content:'解数独。'}])).toBe('');
 expect(missingPuzzlePrelude('这道题第一步怎么试。',[{role:'user',content:'解数独。'},{role:'user',content:'现在讨论象棋。'}])).toBe('');
 expect(missingPuzzlePrelude('这道题第一步怎么试。',[{role:'user',content:'解数独。'},{role:'user',content:'[语音识别待核，不能视为已确认原话]\n解象棋。'}])).toBe('');
});
it('preserves directly supplied finished progress next to a question and passes the raw source into generation',async()=>{
 const user='水已经烧开了，茶叶也放好了，你说下一步做什么？';expect(completedActionSources(user)).toContain(user);
 expect(completedActionSources('如果水已经烧开了，茶叶也放好了呢？')).toEqual([]);
 expect(completedActionSources('茶叶也放好了，这是我刚才的误报，其实还没放茶叶。')).toEqual([]);
 for(const text of ['我没说水已经烧开了，下一步怎么做？','我不确定水已经烧开了，下一步怎么做？','他说明明水已经烧开了，下一步呢？'])expect(completedActionSources(text)).toEqual([]);
 const bodies:any[]=[];vi.stubGlobal('fetch',vi.fn(async(_url:unknown,options:RequestInit)=>{
  bodies.push(JSON.parse(options.body as string));return new Response('data: '+JSON.stringify({choices:[{delta:{content:'我稍稍晾水。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
 }));
 await completeChat({requested:'deepseek',system:'既有设定',user,env:{DEEPSEEK_API_KEY:'fixture'},retrievalMode:'preflight',groundedReply:true,preflightPlanner:()=>async()=>({memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false})});
 expect(JSON.parse(bodies[0].messages.at(-2).content).userProvidedProgressSources).toContain(user);
 expect(bodies[0].messages.at(-1).content).toBe(user);
});
it('uses only an actually read official definition and never substitutes turn detection for response latency',()=>{
 const user='请查一下 LiveKit 官方文档，说明语音响应延迟的定义。';
 const page={url:'https://docs.livekit.io/testing/observability/data/',title:'Data hooks',content:'e2e_latency | Time (in seconds) from when the user stopped speaking to when the agent began responding.'};
 expect(sourceAnchoredResponseLatency(user,[page])).toContain('用户停止说话');
 for(const source of [{...page,url:'https://example.com/doc'},{...page,content:'end_of_turn_delay: end of speech to turn decision'},{...page,content:''},{...page,content:'e2e_latency is not defined as from when the user stopped speaking to when the agent began responding.'},{...page,content:'Incorrect definition (do not use): '+page.content},{...page,content:'<script>const oldExample="'+page.content+'"</script>'}])expect(sourceAnchoredResponseLatency(user,[source])).toBeUndefined();
 expect(sourceAnchoredResponseLatency('比较 LiveKit 和另一产品的响应延迟定义。',[page])).toBeUndefined();
});
it.each([false,true])('does not reinsert an exact authoritative pending receipt into itself (%s)',async characters=>{
 const feedback='原话已保留，记忆仍在处理，尚未确认保存结果。不用重复说，可以继续聊天。';
 const text='这次在聊天中按「绿色」这个新偏好理解。'+feedback+feedback;
 async function* chunks(){yield* characters?[...text]:[text];}
 let result='';for await(const part of guardMemoryAcknowledgements(chunks(),undefined,undefined,{feedback}))result+=part;
 expect(result.match(/原话已保留/g)).toHaveLength(1);expect(result.match(/不用重复说/g)).toHaveLength(1);expect(result).toContain('绿色');
});
it('never treats the first sentence of a partial-write receipt as the entire result',async()=>{
 const feedback='本次已保存1条。另1条仍在处理，尚未确认保存结果。请稍后查询完整结果。';
 async function* chunks(){yield '本次已保存1条。';}
 let result='';for await(const part of guardMemoryAcknowledgements(chunks(),undefined,undefined,{feedback}))result+=part;
 expect(result).toContain('另1条仍在处理');expect(result).toContain('完整结果');
});

it('retains the literal supplied outcome without repairing an uncertain actor or assuming an intended future',()=>{
 const raw='乌霸盒子放上架子，给你留出桌边的位置，接着往下写。';expect(completedActionSources(raw)).toContain(raw);
 for(const raw of ['我来给你留出桌边的位置，接着往下写。','请给你留出桌边的位置，接着往下写。','如果给你留出桌边的位置，接着往下写。','给你留出桌边的位置需要多久？','我准备，给你留出桌边的位置，继续写。'])expect(completedActionSources(raw)).toEqual([]);
});
it('expands one named public metric query without inventing any source URL or overriding other requests',()=>{
 const user='请查一下 Livekit 官方文档，说明语音响应延迟的定义。';expect(responseLatencySearchQuery(user,'old')).toBe('site:docs.livekit.io e2e_latency metrics definition');
 for(const user of ['比较 LiveKit 和其他服务语音响应延迟的定义。','翻译“LiveKit语音响应延迟的定义”。','不要查LiveKit语音响应延迟的定义。','查询LiveKit end_of_turn_delay的定义。'])expect(responseLatencySearchQuery(user,'old')).toBe('old');
});
