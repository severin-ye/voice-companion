import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {completeChat,openChatStream,type ChatInput} from '../server/chat.js';
import {setUsageLedger,type UsageLedger} from '../server/usage.js';
const none={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
const base:ChatInput={requested:'deepseek',system:'完整人设与所有者正文',user:'用三句话讲故事',env:{DEEPSEEK_API_KEY:'fixture'},retrievalMode:'preflight',groundedReply:true,preflightPlanner:()=>async()=>none};
let requests:any[]=[];let answer:(n:number)=>Response;
function payload(args:any,overrides:any={}) {return new Response(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{type:'function',function:{name:'present_reply',arguments:JSON.stringify(args)}}]},...overrides}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}}));}
const good={sentence_1:'小猫走丢了。',sentence_2:'邻居带它回家。',sentence_3:''};
beforeEach(()=>{requests=[];answer=()=>payload(good);vi.stubGlobal('fetch',vi.fn(async(url:any,options:any)=>{requests.push({url:String(url),body:JSON.parse(options.body),signal:options.signal});return answer(requests.length-1);}));});
afterEach(()=>{setUsageLedger(undefined);vi.unstubAllGlobals();});
it('uses strict official schema and presents complete ordered text only',async()=>{
 expect((await completeChat(base)).text).toBe('小猫走丢了。邻居带它回家。');expect(requests).toHaveLength(1);
 const {url,body}=requests[0];expect(url).toBe('https://api.deepseek.com/beta/chat/completions');expect(body.thinking).toEqual({type:'disabled'});
 expect(body.tool_choice).toEqual({type:'function',function:{name:'present_reply'}});const fn=body.tools[0].function;expect(fn.strict).toBe(true);expect(fn.parameters.required).toEqual(Object.keys(good));expect(fn.parameters.additionalProperties).toBe(false);
 const pattern=new RegExp(fn.parameters.properties.sentence_1.pattern,'u');expect(pattern.test('圆周率是3.14。')).toBe(true);expect(pattern.test('甲。乙。')).toBe(false);expect(pattern.test('')).toBe(false);expect(new RegExp(fn.parameters.properties.sentence_3.pattern,'u').test('')).toBe(true);
 expect(body.messages[0].content).toContain(base.system);expect(body.messages.at(-1)).toEqual({role:'user',content:base.user});expect(body.messages.at(-2).content).toContain('actual_retrieval_receipts');
});
it.each(['wrong-name','multiple','extra','malformed','truncated'])('recovers once from %s with the same context',async(kind)=>{
 answer=n=>{if(n)return payload(good);if(kind==='extra')return payload({...good,extra:'bad'});if(kind==='truncated')return payload(good,{finish_reason:'length'});
 return payload(good,{message:{tool_calls:kind==='multiple'?[{function:{name:'present_reply',arguments:JSON.stringify(good)}},{function:{name:'present_reply',arguments:'{}'}}]:[{function:{name:kind==='wrong-name'?'external_action':'present_reply',arguments:kind==='malformed'?'{':JSON.stringify(good)}}]}});};
 expect((await completeChat(base)).text).toBe('小猫走丢了。邻居带它回家。');expect(requests).toHaveLength(2);expect(requests[1].body.messages).toEqual(requests[0].body.messages);
});
it('rejects two invalid attempts without a third call',async()=>{answer=()=>payload({...good,sentence_1:'甲。乙。'});await expect(completeChat(base)).rejects.toThrow();expect(requests).toHaveLength(2);});
it.each([401,402,403,429,500])('does not repeat an unchanged HTTP %s failure',async(status)=>{
 answer=()=>new Response('',{status});
 await expect(completeChat(base)).rejects.toThrow(`HTTP ${status}`);
 expect(requests).toHaveLength(1);
});
it.each([1,12])('uses exactly %s fixed required fields',async(n)=>{answer=()=>payload(Object.fromEntries(Array.from({length:n},(_,i)=>['sentence_'+(i+1),i?'':'完成。'])));expect((await completeChat({...base,user:`用${n}句话回答`})).text).toBe('完成。');expect(requests[0].body.tools[0].function.parameters.required).toHaveLength(n);});

it('preserves actual receipts and native history in one leading system',async()=>{
 const history=[{role:'user' as const,content:'历史原文'},{role:'assistant' as const,content:'完整历史答复。'}];
 const memory=vi.fn(async()=>({status:'ok' as const,data:{fact:'真实栗子'}}));
 await completeChat({...base,history,agent:{queryMemory:memory},preflightPlanner:()=>async()=>({...none,memoryQuery:'猫'})});
 const messages=requests.at(-1).body.messages;expect(messages.filter((m:any)=>m.role==='system')).toHaveLength(1);expect(messages).toContainEqual(history[0]);expect(messages).toContainEqual(history[1]);expect(messages.at(-2).content).toContain('真实栗子');expect(messages.at(-1).content).toBe(base.user);
});
it('records complete truncated JSON usage before rejecting and retrying once',async()=>{
 const usage:any[]=[];setUsageLedger({start(id:string,input:any){usage.push({id,stage:input.stage});},finish(id:string,result:any){usage.find(x=>x.id===id).result=result;}} as unknown as UsageLedger);
 answer=n=>payload(good,{finish_reason:n?'tool_calls':'length'});await completeChat(base);
 expect(usage.map(x=>x.stage)).toEqual(['conversation.reply','conversation.reply-constraint-repair']);expect(usage[0].result).toMatchObject({status:'error',providerUsageComplete:true,finishReason:'length',usage:{totalTokens:30}});expect(requests[0].body).not.toHaveProperty('rejectTruncated');
});
it('uses only one legacy fallback when official Beta is unsupported',async()=>{
 answer=n=>n?new Response('data: '+JSON.stringify({choices:[{delta:{content:'完整故事。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n'):new Response('',{status:400});
 expect((await completeChat(base)).text).toBe('完整故事。');expect(requests).toHaveLength(2);expect(requests[1].url).toBe('https://api.deepseek.com/chat/completions');expect(requests[1].body).not.toHaveProperty('tools');
});
it('cancels pending structured response without publishing or retrying',async()=>{
 let controller!:ReadableStreamDefaultController<Uint8Array>;answer=()=>new Response(new ReadableStream({start(c){controller=c;}}));
 const abort=new AbortController(),stream=await openChatStream({...base,signal:abort.signal}),received:string[]=[];
 const work=(async()=>{for await(const delta of stream.deltas)received.push(delta);})();const rejected=expect(work).rejects.toThrow('stopped');
 await vi.waitFor(()=>expect(requests).toHaveLength(1));abort.abort(new Error('stopped'));controller.close();await rejected;expect(received).toEqual([]);expect(requests).toHaveLength(1);
});
it('discards speculative structured output when actual planning requires memory',async()=>{
 let resolve!:(plan:typeof none)=>void;const plan=new Promise<typeof none>(r=>resolve=r);let pending!:ReadableStreamDefaultController<Uint8Array>;
 answer=n=>n?payload(good):new Response(new ReadableStream({start(c){pending=c;}}));
 const stream=await openChatStream({...base,preflightPlanner:()=>()=>plan,agent:{queryMemory:vi.fn(async()=>({status:'ok' as const,data:{fact:'真实来源'}}))}});
 const work=(async()=>{let result='';for await(const delta of stream.deltas)result+=delta;return result;})();
 await vi.waitFor(()=>expect(requests).toHaveLength(1));resolve({...none,memoryQuery:'事实'} as any);
 expect(await work).toBe('小猫走丢了。邻居带它回家。');expect(requests).toHaveLength(2);expect(requests[0].signal.aborted).toBe(true);pending.close();expect(requests[1].body.messages.at(-2).content).toContain('真实来源');
});

it('accepts standard official v1 configuration without changing the provider',async()=>{
 expect((await completeChat({...base,env:{...base.env,DEEPSEEK_BASE_URL:'https://api.deepseek.com/v1'}})).text).toBe('小猫走丢了。邻居带它回家。');expect(requests[0].url).toBe('https://api.deepseek.com/beta/chat/completions');
});
it('keeps custom proxy destination and legacy streaming contract',async()=>{
 answer=()=>new Response('data: '+JSON.stringify({choices:[{delta:{content:'完整故事。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
 expect((await completeChat({...base,env:{...base.env,DEEPSEEK_BASE_URL:'https://custom.example.invalid/v1'}})).text).toBe('完整故事。');expect(requests).toHaveLength(1);expect(requests[0].url).toBe('https://custom.example.invalid/v1/chat/completions');expect(requests[0].body).not.toHaveProperty('tools');
});
