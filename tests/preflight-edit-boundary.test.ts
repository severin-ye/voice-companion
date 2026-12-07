import {afterEach,expect,it,vi} from 'vitest';
import {openChatStream,type ChatInput} from '../server/chat.js';
import {streamVoiceReply} from '../server/voice/reply-stream.js';
import {streamLiveKitVoiceReply} from '../server/voice/livekit-reply.js';

const prefix='用户，我在。';
const suffix='用户心里有气，我懂。';
const base:ChatInput={requested:'deepseek',system:'角色正文',user:'陪我说说话',groundedReply:true,retrievalMode:'preflight',
 env:{DEEPSEEK_API_KEY:'fixture'},preflightPlanner:()=>async()=>({memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false})};
afterEach(()=>vi.unstubAllGlobals());
function upstream(text:string){return new Response(`data: ${JSON.stringify({choices:[{delta:{content:text}}]})}\n\ndata: [DONE]\n\n`);}
function stub(candidate:Record<string,string>,draft=prefix+suffix){
 const calls:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:unknown,options:RequestInit)=>{
  const body=JSON.parse(options.body as string);calls.push(body);
  return calls.length===1?upstream(draft):Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(candidate)}}]});
 }));return calls;
}
async function render(renderer=streamVoiceReply,overrides:Partial<ChatInput>={}){const chat=await openChatStream({...base,...overrides});const deltas:string[]=[];
 const result=await renderer({deltas:(async function*(){for await(const delta of chat.deltas){deltas.push(delta);yield delta;}})(),
  currentUserText:base.user,synthesize:()=>Buffer.from([0,0]),onAudio:()=>{}});
 return {text:result.text,deltas};
}
it('publishes only the unspoken boundary of a full edited reply through SSE and the real renderer',async()=>{
 const calls=stub({reply:prefix+'我陪着用户。'});
 const result=await render();expect(result.text).toBe(prefix+'我陪着用户。');
 expect(result.deltas.join('')).toBe(result.text);
 expect(JSON.parse(calls[1].messages.at(-2).content)).toMatchObject({spokenPrefix:prefix,draftSuffix:suffix});
});
it('preserves the validated full-reply boundary through the real LiveKit SDK without provider calls',async()=>{
 stub({reply:prefix+'我陪着用户。'});
 const result=await render(streamLiveKitVoiceReply);expect(result.text).toBe(prefix+'我陪着用户。');
 expect(result.deltas.join('')).toBe(result.text);
},15_000);
it('rejects an editor rewrite of an already published prefix and preserves the original unspoken text',async()=>{
 stub({reply:'改写已经播过的话。我陪着。'});expect((await render()).text).toBe(prefix+suffix);
});
it('preserves intentional quoted repetition after the exact immutable boundary',async()=>{
 stub({reply:prefix+`用户要我再说一遍：“${prefix}”`});
 expect((await render()).text).toBe(prefix+`用户要我再说一遍：“${prefix}”`);
});
it('retains the original unspoken text when a legacy suffix reply cannot establish a published boundary',async()=>{
 stub({suffix:prefix+'我陪着用户。'});expect((await render()).text).toBe(prefix+suffix);
});
it.each(['用户刚醒，我陪用户缓一缓。','用户醒了呀，我在。','用户起床了，我在。','用户心里有气，我懂。'])('checks unsupported current-state claims before publication: %s',async draft=>{
 const calls=stub({reply:'用户，早上好。我在。'},draft);
 const planner=vi.fn();
 const result=await render(streamVoiceReply,{user:'自然打个招呼。',agent:{greeting:true},preflightPlanner:()=>planner});
 expect(result.text).toBe('用户，早上好。我在。');expect(planner).not.toHaveBeenCalled();
 expect(JSON.parse(calls[1].messages.at(-2).content)).toMatchObject({spokenPrefix:'',draftSuffix:draft});
});
