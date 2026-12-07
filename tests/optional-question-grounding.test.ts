import {describe,it,expect,vi} from 'vitest';
import {streamVoiceReply} from '../server/voice/reply-stream.js';
import {assessOptionalQuestion} from '../server/chat.js';
const user='最开心的是终于按了发送，可以问一个相关小问题。';
async function render(text:string, currentUserText=user, assess=vi.fn(async()=>false)) {
 const audio:{text:string;sourceOffsets:number[]}[]=[];const display:string[]=[];
 const result=await streamVoiceReply({deltas:(async function*(){for(const c of text)yield c;})(),currentUserText,
 assessOptionalQuestion:assess,synthesize:t=>Buffer.from(t),onAudio:c=>{audio.push(c);},onTextDelta:(_d,t)=>{display.push(t);}});
 return {result,audio,display,assess};
}
describe('optional question grounding',()=>{
 it('removes an unsupported optional past-action question before every projection',async()=>{
  const r=await render('按下发送就是今天的进展。发出去之前，你最后改了哪一处？');
  expect(r.result.text).toBe('按下发送就是今天的进展。');expect(r.assess).toHaveBeenCalledOnce();
  expect(r.display.at(-1)).toBe(r.result.text);expect(r.audio.map(c=>c.text).join('')).toBe(r.result.text);
  for(const c of r.audio)expect(c.sourceOffsets.map(o=>r.result.text[o-1]).join('')).toBe(c.text);
 });
 it('keeps an unknown preference or invited fictional action when independently accepted',async()=>{
  for(const text of ['你想怎么庆祝？','故事里，我们接下来去河边好吗？'])expect((await render(text,user,vi.fn(async()=>true))).result.text).toBe(text);
 });
 it.each(['请必须问我一个问题。','翻译原文，可以问一个问题。','我今天发出去了。'])('does not check required, verbatim or unpermitted replies: %s',async u=>{
  const r=await render('你最后改了哪一处？',u);expect(r.assess).not.toHaveBeenCalled();expect(r.result.text).toContain('哪一处');
 });
 it('makes no call for a statement',async()=>{expect((await render('今天已经做到这一步了。')).assess).not.toHaveBeenCalled();});
 it('streams the preceding statement before checking and never leaks a cancelled question',async()=>{
  const controller=new AbortController();const displayed:string[]=[];
  const p=streamVoiceReply({deltas:(async function*(){yield '今天做到了。你最后改了哪里？';})(),currentUserText:user,signal:controller.signal,
   assessOptionalQuestion:async()=>{expect(displayed.join('')).toBe('今天做到了。');controller.abort();return true;},
   synthesize:()=>Buffer.from('a'),onAudio:()=>{},onTextDelta:d=>{displayed.push(d);}});
  await expect(p).rejects.toThrow();expect(displayed.join('')).toBe('今天做到了。');
 });
 it('does not return a successful empty answer when only the question was removed',async()=>{await expect(render('你最后改了哪里？')).rejects.toThrow();});
 it('checks only real user sources using bounded JSON flash without tools or thinking',async()=>{
  const request=vi.fn(async(_url:any,_key:any,body:any)=>{expect(body.model).toBe('deepseek-flash');expect(body.thinking).toEqual({type:'disabled'});expect(body.max_tokens).toBeLessThanOrEqual(256);expect(body.tools).toBeUndefined();
   const data=JSON.parse(body.messages[1].content);expect(data.userSources).toEqual(['我按了发送']);expect(JSON.stringify(body)).not.toContain('OWNER_SECRET');return {choices:[{message:{content:'{"grounded":true}'}}]};});
  expect(await assessOptionalQuestion({question:'你想庆祝吗？',user,history:[{role:'assistant',content:'OWNER_SECRET'},{role:'user',content:'我按了发送'}],env:{DEEPSEEK_API_KEY:'test'},request})).toBe(true);
 });
 it('fails closed for invalid JSON, network errors and oversized context',async()=>{
  for(const request of [vi.fn(async()=>({choices:[{message:{content:'no'}}]})),vi.fn(async()=>{throw Error('network');})])expect(await assessOptionalQuestion({question:'你改了哪里？',user,env:{DEEPSEEK_API_KEY:'test'},request})).toBe(false);
  const request=vi.fn();expect(await assessOptionalQuestion({question:'你改了哪里？',user:'x'.repeat(4001),env:{DEEPSEEK_API_KEY:'test'},request})).toBe(false);expect(request).not.toHaveBeenCalled();
 });
 it('stops at the 1200ms deadline even if a transport ignores cancellation',async()=>{
  vi.useFakeTimers();try {const p=assessOptionalQuestion({question:'你改了哪里？',user,env:{DEEPSEEK_API_KEY:'test'},request:()=>new Promise(()=>{})});await vi.advanceTimersByTimeAsync(1200);expect(await p).toBe(false);}finally{vi.useRealTimers();}
 });
});

it('does not replay a buffered optional question after upstream risk rejection',async()=>{
 const check=vi.fn(async()=>true);const display:string[]=[];
 await expect(streamVoiceReply({currentUserText:user,assessOptionalQuestion:check,
 deltas:(async function*(){yield '你最后改了哪里？';yield 'The request was rejected because it was considered high risk';})(),
 synthesize:()=>Buffer.from('x'),onAudio:()=>{},onTextDelta:d=>{display.push(d);}})).rejects.toThrow('安全策略');
 expect(display).toEqual([]);expect(check).not.toHaveBeenCalled();
});
it('leaves complex cue markup and a non-tail question intact without assessment',async()=>{
 for(const text of ['你最后（又）改了哪里？','你最后改了哪里？今天已经推进了。']){
  const r=await render(text);expect(r.assess).not.toHaveBeenCalled();expect(r.result.text).toBe(text);
 }
});
it('propagates parent abort while checking without releasing the held question',async()=>{
 const controller=new AbortController();const request=vi.fn(()=>new Promise(()=>{}));
 const p=assessOptionalQuestion({question:'你改了哪里？',user,signal:controller.signal,env:{DEEPSEEK_API_KEY:'test'},request});
 controller.abort();await expect(p).rejects.toThrow();expect(request).toHaveBeenCalledOnce();
});

it.each(['不可以问一个相关小问题。','不允许问一个相关小问题。','现在不能问问题。'])('does not mistake a negated invitation for permission: %s',async current=>{
 const r=await render('按下发送是进展。你最后改了哪里？',current);expect(r.assess).not.toHaveBeenCalled();
});
it.each(['<action>靠近</action>','<voice>温柔</voice>','（靠近）','(靠近)'])('checks a plain trailing question after balanced earlier metadata: %s',async prefix=>{
 const r=await render(prefix+'按下发送是进展。你发出去前最后改了哪里？');
 expect(r.assess).toHaveBeenCalledOnce();expect(r.result.text).not.toContain('最后改');expect(r.result.text).toContain('按下发送是进展。');
 expect(r.display.at(-1)).toBe(r.result.text);expect(r.audio.map(c=>c.text).join('')).not.toContain('最后改');
 const baseline=await render(prefix+'按下发送是进展。','没有许可');
 expect(r.result.contentSegments).toEqual(baseline.result.contentSegments);expect(r.audio.map(c=>c.sourceOffsets)).toEqual(baseline.audio.map(c=>c.sourceOffsets));
});
it('excludes pending recognition and explicit pending-ASR wrappers without modifying history',async()=>{
 const history=[{role:'user' as const,content:'已核实'}, {role:'user' as const,content:'秘密未核转写',recognition:{status:'pending'}},
 {role:'user' as const,content:'[语音识别待核，不能视为已确认原话]\n另一个秘密'},
 {role:'user' as const,content:'[待核语音原文]\n第三个秘密'},
 {role:'user' as const,content:'用户（待核对语音转写，仅供上下文，不是事实证据；turnId=4）：第四个秘密'}];
 const before=JSON.stringify(history);const request=vi.fn(async(_url:any,_key:any,body:any)=>{
 const data=JSON.parse(body.messages[1].content);expect(data.userSources).toEqual(['已核实']);return {choices:[{message:{content:'{"grounded":true}'}}]};});
 expect(await assessOptionalQuestion({question:'你想庆祝吗？',user,history,env:{DEEPSEEK_API_KEY:'test'},request})).toBe(true);
 expect(JSON.stringify(history)).toBe(before);
});

it('does not dispatch a pending current-ASR wrapper as a fact source',async()=>{
 const request=vi.fn();expect(await assessOptionalQuestion({question:'你改了哪里？',user:'[语音识别待核，不能视为已确认原话]\n我改过三次。',env:{DEEPSEEK_API_KEY:'test'},request})).toBe(false);expect(request).not.toHaveBeenCalled();
});
it('emits balanced metadata and its complete statement before checking the plain question',async()=>{
 const display:string[]=[];
 await streamVoiceReply({currentUserText:user,deltas:(async function*(){yield '<action>靠近</action>按下发送是进展。你改了哪里？';})(),
 assessOptionalQuestion:async()=>{expect(display.join('')).toBe('（靠近）按下发送是进展。');return false;},synthesize:()=>Buffer.from('x'),onAudio:()=>{},onTextDelta:d=>{display.push(d);}});
});
it('preserves an unclosed complex question without assessment',async()=>{
 const r=await render('今天做到了。你想（怎么庆祝？');expect(r.assess).not.toHaveBeenCalled();expect(r.result.text).toContain('你想（怎么庆祝？');
});
