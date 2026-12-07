import { afterEach, expect, it, vi } from 'vitest';
import { memoryReceiptOnly, prepareMemoryForConversation, resolveMemoryFeedback } from '../server/memory-foreground.js';
import { streamVoiceReply } from '../server/voice/reply-stream.js';

afterEach(() => vi.useRealTimers());
const pending = '原话已保留，尚未确认保存结果。';
async function* unused() { throw Error('receipt-only must not consume model'); yield ''; }
it('recognizes a concrete self preference with an explicit trailing save request only', () => {
 const prepared={feedback:pending};
 for(const text of ['我读书时喜欢用蓝色书签，请你记住这个偏好。','我喜欢热茶，请你记住这个偏好。','我每天晚上十点睡觉，请你记住这个习惯。','我不喜欢太甜的咖啡，请你记住这个偏好','我每天早上喜欢喝不加糖的热咖啡，请你记住这个偏好。']) expect(memoryReceiptOnly(text,prepared)).toBe(true);
 for(const text of ['我喜欢热茶，请你记住这个偏好，再推荐几种茶。','翻译：我喜欢热茶，请你记住这个偏好','请翻译“我喜欢热茶，请你记住这个偏好”','我喜欢热茶，你觉得好吗？请你记住这个偏好','我喜欢热茶，帮我买一杯，请你记住这个偏好','我喜欢热茶，再说个笑话，请你记住这个偏好']) expect(memoryReceiptOnly(text,prepared)).toBe(false);
});
it('keeps immediate prepared result identity and exposes eventual authoritative completion after handoff',async()=>{
 const ready={feedback:'已保存热茶偏好。'};
 expect(await prepareMemoryForConversation(async()=>ready)).toBe(ready);
 let finish!:(value:typeof ready)=>void;
 const durable=new Promise<typeof ready>(resolve=>finish=resolve);
 const foreground=await prepareMemoryForConversation(()=>durable);
 expect(foreground?.completion).toBeInstanceOf(Promise);
 finish(ready);
 await expect(foreground?.completion).resolves.toBe(ready);
});
it('waits within a bounded receipt-only window and returns real feedback',async()=>{
 vi.useFakeTimers();
 let finish!:(value:{feedback:string})=>void;
 const completion=new Promise<{feedback:string}>(resolve=>finish=resolve);
 const work=resolveMemoryFeedback({feedback:pending,completion},undefined,50);
 await vi.advanceTimersByTimeAsync(40);
 finish({feedback:'这次记忆已经保存：热茶偏好。'});
 await expect(work).resolves.toBe('这次记忆已经保存：热茶偏好。');
 expect(vi.getTimerCount()).toBe(0);
});
it('keeps truthful pending on timeout or unavailable final feedback',async()=>{
 vi.useFakeTimers();
 const work=resolveMemoryFeedback({feedback:pending,completion:new Promise(()=>{})},undefined,50);
 await vi.advanceTimersByTimeAsync(50);
 await expect(work).resolves.toBe(pending);
 await expect(resolveMemoryFeedback({feedback:pending,completion:Promise.resolve({})})).resolves.toBe(pending);
 await expect(resolveMemoryFeedback({feedback:pending,completion:Promise.reject(Error('provider unavailable'))})).resolves.toBe(pending);
});
it('aborts the foreground receipt wait without cancelling durable write',async()=>{
 let persisted=false;
 let finish!:(value:{feedback:string})=>void;
 const completion=new Promise<{feedback:string}>(resolve=>finish=resolve).then(value=>{persisted=true;return value;});
 const controller=new AbortController();
 const work=resolveMemoryFeedback({feedback:pending,completion},controller.signal);
 controller.abort(Error('interrupted'));
 await expect(work).rejects.toThrow('interrupted');
 finish({feedback:'已保存。'});
 await completion;
 expect(persisted).toBe(true);
});
it('renders completed receipt instead of stale pending before any text or synthesis',async()=>{
 const spoken:string[]=[];
 const result=await streamVoiceReply({deltas:unused(),memoryFeedback:pending,memoryFeedbackOnly:true,
  resolveMemoryFeedback:async()=> '这次记忆已经保存：热茶偏好。',
  synthesize:async text=>{spoken.push(text);return Buffer.from([1]);},onAudio:()=>{}});
 expect(result.text).toBe('这次记忆已经保存：热茶偏好。');
 expect(spoken.join('')).toBe(result.text);
});
it('does not resolve or wait for optional feedback on ordinary conversation',async()=>{
 const resolve=vi.fn(async()=> '已保存。');
 async function* chunks(){yield '今天心情很好。';}
 const result=await streamVoiceReply({deltas:chunks(),memoryFeedback:pending,resolveMemoryFeedback:resolve,
  synthesize:async()=>Buffer.from([1]),onAudio:()=>{}});
 expect(resolve).not.toHaveBeenCalled();
 expect(result.text).toContain('今天心情很好');
});
it('acknowledges the exact supplied save object while durable completion remains a separate state',async()=>{
 const text='我读书时喜欢用蓝色书签，请你记住这个偏好。';
 let finish!:(value:{feedback:string})=>void;
 const completion=new Promise<{feedback:string}>(resolve=>finish=resolve);
 const prepared=await prepareMemoryForConversation(()=>completion,undefined,text);
 expect(prepared?.feedback).toContain('我读书时喜欢用蓝色书签');
 expect(prepared?.feedback).toContain('暂时还不能说已经记下');
 expect(prepared?.feedback).not.toContain('已经保存');
 const spoken:string[]=[];
 await streamVoiceReply({deltas:unused(),memoryFeedback:prepared?.feedback,memoryFeedbackOnly:true,
  synthesize:async value=>{spoken.push(value);return Buffer.from([1]);},onAudio:()=>{}});
 // The first actual TTS segment must acknowledge the retained request and its
 // pending state, rather than spending a whole segment only repeating its object.
 expect(spoken[0]).toContain('我读书时喜欢用蓝色书签');
 expect(spoken.join('')).toContain('不用重说');
 expect(spoken[0]).toContain('暂时还不能说已经记下');
 finish({feedback:'已保存蓝色书签偏好。'});
 await expect(resolveMemoryFeedback(prepared)).resolves.toBe('已保存蓝色书签偏好。');
});
it('does not add a fixed foreground delay when the durable operation is still pending',async()=>{
 vi.useFakeTimers();let observed:string|undefined;
 const work=resolveMemoryFeedback({feedback:pending,completion:new Promise(()=>{})}).then(value=>observed=value);
 await vi.advanceTimersByTimeAsync(0);
 expect(observed).toBe(pending);await work;
});
