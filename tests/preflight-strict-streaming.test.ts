import {afterEach,expect,it,vi} from 'vitest';
import {completeChat,openChatStream,type ChatInput} from '../server/chat.js';
import {setUsageLedger,type UsageLedger} from '../server/usage.js';
const none={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
const base:ChatInput={requested:'deepseek',system:'fixture',user:'用三句话讲故事',env:{DEEPSEEK_API_KEY:'fixture',SUMOER_REPLY_EDIT_DEADLINE_MS:'0'},retrievalMode:'preflight',groundedReply:true,preflightPlanner:()=>async()=>none};
const encoder=new TextEncoder();
function fixture(input:Partial<ChatInput>={}) {
 let controller!:ReadableStreamDefaultController<Uint8Array>;
 const fetch=vi.fn(async()=>new Response(new ReadableStream({start(c){controller=c;}}),{headers:{'content-type':'text/event-stream'}}));vi.stubGlobal('fetch',fetch);
 const payload=(value:any,bytewise=false)=>{const bytes=encoder.encode('data: '+JSON.stringify(value)+'\r\n\r\n');if(bytewise)for(const byte of bytes)controller.enqueue(new Uint8Array([byte]));else controller.enqueue(bytes);};
 const args=(text:string,first=false,bytewise=false)=>payload({choices:[{index:0,delta:{tool_calls:[{index:0,...(first?{id:'call1',type:'function'}:{}),function:{...(first?{name:'present_reply'}:{}),arguments:text}}]},finish_reason:null}]},bytewise);
 const finish=(reason='tool_calls')=>{payload({choices:[{index:0,delta:{},finish_reason:reason}]});payload({choices:[],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}});controller.enqueue(encoder.encode('data: [DONE]\n\n'));controller.close();};
 const received:string[]=[];let error:unknown;
 const start=async()=>{const stream=await openChatStream({...base,...input});const work=(async()=>{try{for await(const delta of stream.deltas)received.push(delta);return {text:received.join('')};}catch(e){error=e;return undefined;}})();await vi.waitFor(()=>expect(fetch).toHaveBeenCalledTimes(1));return work;};
 return {fetch,args,finish,received,start,transportError(){controller.error(new Error('transport stopped'));},get error(){return error;}};
}
afterEach(()=>{vi.unstubAllGlobals();setUsageLedger(undefined);});
it('publishes only complete locally validated slots before unfinished response, preserving UTF8/escaped JSON and final text',async()=>{
 const f=fixture();const work=f.start();await vi.waitFor(()=>expect(f.fetch).toHaveBeenCalledTimes(1));
 f.args('{"sentence_1":"小猫说\\"回',true,true);await new Promise(r=>setTimeout(r,10));expect(f.received).toEqual([]);
 f.args('家\\"。",',false,true);await vi.waitFor(()=>expect(f.received.join('')).toBe('小猫说"回家"。'));
 f.args('"sentence_2":"它回家了。","sentence_3":""}');f.finish();const result=await work;
 expect(result?.text).toBe('小猫说"回家"。它回家了。');expect(f.received.join('')).toBe(result?.text);expect(f.fetch).toHaveBeenCalledTimes(1);
});
it.each(['extra','duplicate','truncated','wrong-finish','second-call'])('preserves honest partial and never replays after late %s',async(kind)=>{
 const usage:any[]=[];setUsageLedger({start(){},finish(_id:string,result:any){usage.push(result);}} as unknown as UsageLedger);
 const f=fixture();const work=f.start();await vi.waitFor(()=>expect(f.fetch).toHaveBeenCalledTimes(1));f.args('{"sentence_1":"第一句。",',true);await vi.waitFor(()=>expect(f.received.join('')).toBe('第一句。'));
 f.args(kind==='extra'?'"extra":"坏。"}':kind==='duplicate'?'"sentence_1":"重复。"}':kind==='truncated'?'"sentence_2":"未完':'"sentence_2":"","sentence_3":""}');
 if(kind==='second-call')f.args('',true);
 f.finish(kind==='wrong-finish'?'length':'tool_calls');await work;expect(f.error).toBeTruthy();expect(f.fetch).toHaveBeenCalledTimes(1);expect(f.received.join('')).toBe('第一句。');
 expect(usage.at(-1)).toMatchObject({status:'error',providerUsageComplete:true,usage:{totalTokens:30}});
});
it('accepts arbitrary valid key order and only releases the contiguous prefix',async()=>{
 const f=fixture();const work=f.start();await vi.waitFor(()=>expect(f.fetch).toHaveBeenCalledTimes(1));f.args('{"sentence_2":"第二句。",',true);await new Promise(r=>setTimeout(r,10));expect(f.received).toEqual([]);
 f.args('"sentence_1":"第一句。","sentence_3":""}');await vi.waitFor(()=>expect(f.received.join('')).toBe('第一句。第二句。'));f.finish();expect((await work)?.text).toBe('第一句。第二句。');
});
it('holds explicit exclusions through final edit gates',async()=>{
 const f=fixture({user:'用三句话讲故事，不要提雨'});const work=f.start();await vi.waitFor(()=>expect(f.fetch).toHaveBeenCalledTimes(1));f.args('{"sentence_1":"第一句。",',true);await new Promise(r=>setTimeout(r,15));expect(f.received).toEqual([]);
 f.args('"sentence_2":"","sentence_3":""}');f.finish();await work; // editor may time out; the stream still cannot bypass it.
 expect(f.received.join('')).toBe('第一句。');
});
it('cancellation publishes zero late slots and records already observed usage',async()=>{
 const usage:any[]=[];setUsageLedger({start(){},finish(_id:string,result:any){usage.push(result);}} as unknown as UsageLedger);
 const abort=new AbortController(),f=fixture({signal:abort.signal});const work=f.start();await vi.waitFor(()=>expect(f.fetch).toHaveBeenCalledTimes(1));f.args('{"sentence_1":"还没',true);abort.abort(new Error('stopped'));await work;
 expect(f.received).toEqual([]);expect(f.fetch).toHaveBeenCalledTimes(1);expect(usage.at(-1).status).toBe('cancelled');
});
it('never publishes discarded speculative SSE sentences',async()=>{
 let resolve!:(value:any)=>void;const plan=new Promise<any>(r=>resolve=r);
 const f=fixture({preflightPlanner:()=>()=>plan,agent:{queryMemory:async()=>({status:'ok',data:{fact:'来源'}})}});
 const work=f.start();await vi.waitFor(()=>expect(f.fetch).toHaveBeenCalledTimes(1));f.args('{"sentence_1":"被丢弃的猜测。",',true);
 await new Promise(r=>setTimeout(r,20));expect(f.received).toEqual([]);
 f.fetch.mockResolvedValue(Response.json({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{type:'function',function:{name:'present_reply',arguments:'{"sentence_1":"真实回答。","sentence_2":"","sentence_3":""}'}}]}}]}));
 resolve({...none,memoryQuery:'事实'});await work;expect(f.received.join('')).toBe('真实回答。');expect(f.fetch).toHaveBeenCalledTimes(2);
});
it('completeChat returns the exact joined validated streamed sentences and complete usage',async()=>{
 const usage:any[]=[];setUsageLedger({start(){},finish(_id:string,result:any){usage.push(result);}} as unknown as UsageLedger);
 const chunks=[{choices:[{index:0,delta:{tool_calls:[{index:0,id:'one',type:'function',function:{name:'present_reply',arguments:'{"sentence_1":"完整一句。","sentence_2":"","sentence_3":""}'}}]}}]},
 {choices:[{index:0,delta:{},finish_reason:'tool_calls'}]},{choices:[],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}}];
 vi.stubGlobal('fetch',vi.fn(async()=>new Response(chunks.map(x=>'data: '+JSON.stringify(x)+'\n\n').join('')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})));
 expect((await completeChat(base)).text).toBe('完整一句。');expect(usage.at(-1)).toMatchObject({status:'success',providerUsageComplete:true,usage:{totalTokens:5}});
});
it('does not repair a transport failure after a safe spoken prefix',async()=>{
 const f=fixture();const work=f.start();await vi.waitFor(()=>expect(f.fetch).toHaveBeenCalledTimes(1));f.args('{"sentence_1":"已说的一句。",',true);
 await vi.waitFor(()=>expect(f.received.join('')).toBe('已说的一句。'));f.transportError();await work;expect(f.error).toBeTruthy();expect(f.fetch).toHaveBeenCalledTimes(1);
});
