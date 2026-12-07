import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {completeChat,openChatStream,explicitSentenceLimit,countVisibleSentences,type ChatInput} from '../server/chat.js';
import {setUsageLedger,type UsageLedger} from '../server/usage.js';
import type {RetrievalPlan} from '../server/agent/preflight.js';

const none:RetrievalPlan={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
const base:ChatInput={requested:'deepseek',system:'原人设；年龄与亲密设定正文和锁保留。',user:'用两三句话讲个小故事。',
 env:{DEEPSEEK_API_KEY:'fixture',DEEPSEEK_BASE_URL:'https://legacy.example.invalid'},retrievalMode:'preflight',groundedReply:true,preflightPlanner:()=>async()=>none};
const requests:Array<{body:any;signal:AbortSignal}>=[],usage:Array<{id:string;stage:string;result?:any}>=[];
let respond:(index:number)=>Response;
function sse(text:string){return new Response(`data: ${JSON.stringify({choices:[{delta:{content:text},finish_reason:'stop'}]})}\n\ndata: ${JSON.stringify({choices:[],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}})}\n\ndata: [DONE]\n\n`);}
function live(){let controller!:ReadableStreamDefaultController<Uint8Array>;const encoder=new TextEncoder();
 const response=new Response(new ReadableStream<Uint8Array>({start(value){controller=value;}}));
 return {response,delta(text:string){controller.enqueue(encoder.encode(`data: ${JSON.stringify({choices:[{delta:{content:text}}]})}\n\n`));},
 finish(){controller.enqueue(encoder.encode('data: [DONE]\n\n'));controller.close();}};}
async function collect(stream:Awaited<ReturnType<typeof openChatStream>>){let text='';for await(const delta of stream.deltas)text+=delta;return text;}
beforeEach(()=>{requests.length=0;usage.length=0;respond=index=>sse(index===0?'开头。起因。经过。结尾。':'小猫迷路了。它跟着灯火回了家。');
 setUsageLedger({start(id:string,input:any){usage.push({id,stage:input.stage});},finish(id:string,result:any){usage.find(call=>call.id===id)!.result=result;}} as unknown as UsageLedger);
 vi.stubGlobal('fetch',vi.fn(async(_url:unknown,options:RequestInit)=>{const index=requests.length;requests.push({body:JSON.parse(options.body as string),signal:options.signal as AbortSignal});return respond(index);}));});
afterEach(()=>{setUsageLedger(undefined);vi.unstubAllGlobals();});

it.each([['用三句话回答',3],['不超过3句',3],['讲个二三句小故事',3],['两三句的小故事',3],['先用五句话，改成用两句话',2],['用12句说明',12]])('extracts literal bounded instruction %s',(text,limit)=>{expect(explicitSentenceLimit(text)).toBe(limit);});
it.each(['随便聊两句','不要用三句话回答','不用限制在三句话','至少三句话','翻译“用三句话回答”','引用：用三句话回答','他说：用三句话回答','用13句话回答','不要超过3.14句','用三句话回答，不限制句数了'])('ignores nonbinding, quoted, negated or cancelled instructions %s',text=>{expect(explicitSentenceLimit(text)).toBeUndefined();});
it('counts visible Chinese and English sentence endings without splitting decimals or trailing quotation marks',()=>{
 expect(countVisibleSentences('<p>圆周率是3.14。真的？！</p>最后没有句号')).toBe(3);
 expect(countVisibleSentences('He paid 3.14. Really?! “Yes.”')).toBe(3);
 expect(countVisibleSentences('“回家了。”')).toBe(1);
});
it('counts a standalone visible action or preface even when its terminal punctuation is omitted',()=>{
 expect(countVisibleSentences('<action>我坐近些</action>小猫迷路了。它回家了。')).toBe(3);
 expect(countVisibleSentences('（我坐近些）\n\n小猫迷路了。它回家了。')).toBe(3);
 expect(countVisibleSentences('（我坐近些）\n小猫迷路了。它回家了。')).toBe(3);
 expect(countVisibleSentences('先讲个短的\n\n小猫迷路了。它回家了。')).toBe(3);
 expect(countVisibleSentences('<action>我坐近些。</action>\n\n小猫迷路了。它回家了。')).toBe(3);
 expect(countVisibleSentences('小猫（叫作米粒）迷路了。它回家了。')).toBe(2);
});
it.each(['十三句小故事','23句小故事','翻译下面这句话：用三句话回答','把用三句话回答翻译成英文','请读‘用三句话回答’这段引文','不是两三句的小故事'])('does not reinterpret embedded text or longer numbers as limits: %s',text=>{expect(explicitSentenceLimit(text)).toBeUndefined();});
it('accepts a real outer instruction when the translated quotation contains another limit',()=>{
 expect(explicitSentenceLimit('请用三句话翻译“用五句话回答”。')).toBe(3);
 expect(explicitSentenceLimit('不要用三句话，改用五句说明。')).toBe(5);
});
it.each([
 ['你接着现在的状态聊一句，也帮我确认新的碰面日期。',1],
 ['青逛，三句话讲一个轻松完整的小故事，不要先问我！',3],
 ['3句话讲述这件事',3],['两句话回答这个问题',2],['三句话说清楚',3],
 ['请回复一句',1],['你回应一句就好',1],['只说两句',2],['只回复两句',2],
 ['先三句话讲故事，改用两句话回答。',2],
])('recognizes natural explicit output instruction %s',(text,limit)=>{expect(explicitSentenceLimit(text)).toBe(limit);});
it.each(['聊两句','随便聊两句','他说了一句话','我想起三句话','三句话的意思是什么','讨论三句话讲故事的技巧',
 '不要三句话回答','不要聊一句','我回复一句','引用：三句话讲一个故事','翻译：请回复一句',
 '十三句话讲述这件事','23句话回答','买三句话剧门票','三句话讲故事是什么意思',
 '三句话讲故事，取消句数限制','至少三句话讲述这件事','不想聊一句','不止三句话回答',
])('ignores descriptive or nonbinding sentence mentions %s',text=>{expect(explicitSentenceLimit(text)).toBeUndefined();});
it.each([
 ['你接着现在的状态聊一句，也帮我确认新的碰面日期。',1],
 ['青逛，三句话讲一个轻松完整的小故事，不要先问我！',3],
])('enforces the natural instruction while preserving the exact current transcript %s',async(user,limit)=>{
 respond=index=>sse(index===0?'一。二。三。四。':'故事有起因，也有结尾。');
 const result=await completeChat({...base,user});expect(countVisibleSentences(result.text)).toBeLessThanOrEqual(limit);
 expect(requests).toHaveLength(2);
 for(const request of requests)expect(request.body.messages.at(-1)).toEqual({role:'user',content:user});
 expect(usage.map(call=>call.stage)).toEqual(['conversation.reply','conversation.reply-constraint-repair']);
});
it('preserves ordinary grounded streaming and call count without an explicit limit',async()=>{
 const answer=live();respond=()=>answer.response;
 const stream=await openChatStream({...base,user:'随便聊两句'}),iterator=stream.deltas[Symbol.asyncIterator](),first=iterator.next();
 await vi.waitFor(()=>expect(requests).toHaveLength(1));answer.delta('第一句。');expect((await first).value).toBe('第一句。');
 answer.finish();expect((await iterator.next()).done).toBe(true);expect(requests).toHaveLength(1);
});
it('holds a conforming explicit answer until complete and publishes its original text without repair',async()=>{
 const answer=live();respond=()=>answer.response;
 const stream=await openChatStream(base),iterator=stream.deltas[Symbol.asyncIterator](),received=vi.fn(),first=iterator.next().then(v=>{received(v);return v;});
 await vi.waitFor(()=>expect(requests).toHaveLength(1));answer.delta('小猫迷路了。');await new Promise(r=>setTimeout(r,0));expect(received).not.toHaveBeenCalled();
 answer.delta('它回家了。');answer.finish();expect((await first).value).toBe('小猫迷路了。它回家了。');expect((await iterator.next()).done).toBe(true);expect(requests).toHaveLength(1);
});
it('normalizes the literal sentence upper bound before the first provider draft without rewriting the user',async()=>{
 const user='青逛，三句话讲一个轻松完整的小故事，不要先问我！';
 respond=()=>sse('小猫走丢了。邻居送它回了家。');
 expect((await completeChat({...base,user})).text).toBe('小猫走丢了。邻居送它回了家。');
 expect(requests).toHaveLength(1);
 expect(requests[0].body.messages[0].content).toContain('当前回答最多3句');
 expect(requests[0].body.messages.at(-1)).toEqual({role:'user',content:user});
});
it('repairs only once, keeps drafts private, native roles and real receipts, and accounts for complete provider usage',async()=>{
 const memory=vi.fn(async()=>({status:'ok' as const,data:{fact:'真实栗子'}}));
 const history=[{role:'user' as const,content:'旧识别',recognition:{status:'pending'}},{role:'assistant' as const,content:'已播。未播。',playback:{interrupted:true,incomplete:true,spokenPrefix:'已播。'}}];
 const result=await completeChat({...base,history,agent:{queryMemory:memory},preflightPlanner:()=>async()=>({...none,memoryQuery:'猫'})});
 expect(result.text).toBe('小猫迷路了。它跟着灯火回了家。');expect(requests).toHaveLength(2);
 const original=requests[0].body.messages,repair=requests[1].body.messages;
 expect(repair[0].content).toContain(base.system);expect(repair[0].content).toContain('3');
 expect(repair.slice(1,-3)).toEqual(original.slice(1,-2));expect(repair.at(-2)).toEqual(original.at(-2));
 expect(repair.at(-1)).toEqual({role:'user',content:base.user});
 expect(JSON.parse(repair.at(-3).content)).toEqual({kind:'sentence-repair-draft',draft:'开头。起因。经过。结尾。'});
 expect(JSON.stringify(repair.at(-2))).toContain('真实栗子');expect(repair[1].content).toContain('语音识别待核');expect(repair[2].content).toContain('用户在此打断');
 expect(requests[1].body).toMatchObject({model:requests[0].body.model,temperature:0,max_tokens:768});
 expect(usage.map(c=>c.stage)).toEqual(['conversation.reply','conversation.reply-constraint-repair']);
 expect(usage.every(c=>c.result.status==='success'&&c.result.providerUsageComplete&&c.result.usage.totalTokens===30)).toBe(true);
});
it('does not publish an excessive draft or partial repair before validating the entire repair',async()=>{
 const draft=live(),repair=live();respond=index=>index===0?draft.response:repair.response;
 const stream=await openChatStream(base),iterator=stream.deltas[Symbol.asyncIterator](),received=vi.fn(),first=iterator.next().then(v=>{received(v);return v;});
 await vi.waitFor(()=>expect(requests).toHaveLength(1));draft.delta('一。二。三。四。');draft.finish();
 await vi.waitFor(()=>expect(requests).toHaveLength(2));repair.delta('小猫迷路了。');
 await new Promise(r=>setTimeout(r,0));expect(received).not.toHaveBeenCalled();repair.delta('它回家了。');repair.finish();
 expect((await first).value).toBe('小猫迷路了。它回家了。');expect((await iterator.next()).done).toBe(true);
});
it('rejects a second nonconforming answer with no partial output or third call',async()=>{
 respond=()=>sse('一。二。三。四。');const stream=await openChatStream(base),received:string[]=[];
 await expect((async()=>{for await(const delta of stream.deltas)received.push(delta);})()).rejects.toThrow('本次答复未满足明确的句数要求，请重试。');
 expect(received).toEqual([]);expect(requests).toHaveLength(2);expect(usage.every(c=>c.result.providerUsageComplete)).toBe(true);
});
it.each([0,1])('rejects provider truncation at bounded call %s after consuming its final usage block',async truncatedIndex=>{
 respond=index=>index===truncatedIndex?new Response(`data: ${JSON.stringify({choices:[{delta:{content:'不完整的故事'},finish_reason:'length'}]})}\n\ndata: ${JSON.stringify({choices:[],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}})}\n\ndata: [DONE]\n\n`):sse('一。二。三。四。');
 const stream=await openChatStream(base),received:string[]=[];
 await expect((async()=>{for await(const delta of stream.deltas)received.push(delta);})()).rejects.toThrow('本次答复被截断，未接受不完整结果。');
 expect(received).toEqual([]);expect(requests).toHaveLength(truncatedIndex+1);
 expect(usage[truncatedIndex].result).toMatchObject({status:'error',providerUsageComplete:true,finishReason:'length',usage:{totalTokens:30}});
 expect(requests[truncatedIndex].body).not.toHaveProperty('rejectTruncated');
});
it('retains the existing default behavior for unconstrained provider length endings',async()=>{
 respond=()=>new Response(`data: ${JSON.stringify({choices:[{delta:{content:'原有流式内容'},finish_reason:'length'}]})}\n\ndata: [DONE]\n\n`);
 expect(await collect(await openChatStream({...base,user:'随便聊两句'}))).toBe('原有流式内容');
 expect(requests).toHaveLength(1);expect(usage[0].result.status).toBe('success');
});
it('cancels a bounded initial draft without publishing or starting repair',async()=>{
 const answer=live(),controller=new AbortController();respond=()=>answer.response;
 const stream=await openChatStream({...base,signal:controller.signal}),received:string[]=[];
 const work=(async()=>{for await(const delta of stream.deltas)received.push(delta);})();const rejected=expect(work).rejects.toThrow('stopped');
 await vi.waitFor(()=>expect(requests).toHaveLength(1));answer.delta('一。二。三。四。');await new Promise(r=>setTimeout(r,0));controller.abort(new Error('stopped'));await rejected;
 answer.delta('迟到内容。');answer.finish();await vi.waitFor(()=>expect(usage[0].result?.status).toBe('cancelled'));
 expect(received).toEqual([]);expect(requests).toHaveLength(1);
});
it('cancels an in-progress repair without late output',async()=>{
 const answer=live(),controller=new AbortController();respond=index=>index===0?sse('一。二。三。四。'):answer.response;
 const stream=await openChatStream({...base,signal:controller.signal}),received:string[]=[];
 const work=(async()=>{for await(const delta of stream.deltas)received.push(delta);})();const rejected=expect(work).rejects.toThrow('stopped');
 await vi.waitFor(()=>expect(requests).toHaveLength(2));controller.abort(new Error('stopped'));await rejected;
 answer.delta('迟到答复。');answer.finish();await vi.waitFor(()=>expect(usage[1].result?.status).toBe('cancelled'));expect(received).toEqual([]);
});
it('discards a speculative repair when actual planning requires tools',async()=>{
 let resolve!:(plan:RetrievalPlan)=>void;const plan=new Promise<RetrievalPlan>(r=>resolve=r),repair=live();
 respond=index=>index===0?sse('一。二。三。四。'):index===1?repair.response:sse('有真实依据。故事结束。');
 const stream=await openChatStream({...base,agent:{queryMemory:vi.fn(async()=>({status:'ok' as const,data:{fact:'真实来源'}}))},preflightPlanner:()=>()=>plan});
 const work=collect(stream);await vi.waitFor(()=>expect(requests).toHaveLength(2));resolve({...none,memoryQuery:'事实'});
 expect(await work).toBe('有真实依据。故事结束。');expect(requests).toHaveLength(3);expect(requests[1].signal.aborted).toBe(true);
 repair.delta('迟到错误。');repair.finish();await vi.waitFor(()=>expect(usage[1].result?.status).toBe('cancelled'));
 expect(JSON.stringify(requests[2].body.messages.at(-2))).toContain('真实来源');
});


it('holds an explicit content exclusion from the first sentence and edits with minimal context and complete usage',async()=>{
 respond=index=>index===0?sse('主体居中。另一侧放陪衬。'):Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({suffix:'主体居中。两侧都留白。'})}}],usage:{prompt_tokens:12,completion_tokens:8,total_tokens:20}});
 const result=await completeChat({...base,user:'两侧都留白，不要陪衬',history:[{role:'user',content:'我想要简洁的布局。'}]});
 expect(result.text).toBe('主体居中。两侧都留白。');expect(requests).toHaveLength(2);
 const edit=requests[1].body;expect(edit.model).toBe('deepseek-flash');expect(edit.thinking).toEqual({type:'disabled'});
 expect(JSON.parse(edit.messages.at(-2).content)).toMatchObject({spokenPrefix:'',draftSuffix:'主体居中。另一侧放陪衬。'});
 expect(edit.messages.at(-1)).toEqual({role:'user',content:'两侧都留白，不要陪衬'});
 expect(JSON.stringify(edit)).not.toContain(base.system);expect(edit.messages[1]).toEqual({role:'user',content:'我想要简洁的布局。'});
 expect(usage.map(call=>call.stage)).toEqual(['conversation.reply','conversation.reply-check']);expect(usage.every(call=>call.result)).toBe(true);
 expect(usage[1].result.usage).toMatchObject({inputTokens:12,outputTokens:8});
});
it.each(['invalid','timeout','disabled'])('selective %s preserves draft with zero retries',async(mode)=>{
 let calls=0;
 vi.stubGlobal('fetch',vi.fn(async(_url:unknown,options:RequestInit)=>{
  calls++;if(calls===1)return sse('检索没找到，所以没有旧偏好。');
  if(mode==='timeout')return new Promise<Response>((_resolve,reject)=>{options.signal!.addEventListener('abort',()=>reject(options.signal!.reason),{once:true});});
  return Response.json({choices:[{finish_reason:'stop',message:{content:'not JSON'}}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}});
 }));
 const result=await completeChat({...base,user:'说一下这个结果',env:{...base.env,SUMOER_REPLY_EDIT_DEADLINE_MS:mode==='disabled'?'0':'10'}});
 expect(result.text).toBe('检索没找到，所以没有旧偏好。');expect(calls).toBe(mode==='disabled'?1:2);expect(usage.every(call=>call.result)).toBe(true);
});
