import {expect,it} from 'vitest';
import {prepareMemoryForConversation} from '../server/memory-foreground.js';
import {streamVoiceReply} from '../server/voice/reply-stream.js';
import {memoryWriteReceipt} from '../shared/memory-write.js';

it('does not invent a pending save notice for an ordinary conversational correction',async()=>{
 let finish!:(value:{})=>void;const work=new Promise<{}>(resolve=>finish=resolve);
 const prepared=await prepareMemoryForConversation(()=>work,undefined,'我说的是手机游戏，不是电脑游戏。');
 expect(prepared?.feedback).toBeUndefined();expect(prepared?.completion).toBeInstanceOf(Promise);
 const result={};finish(result);await expect(prepared?.completion).resolves.toBe(result);
});
it('keeps an explicit save request pending without speaking internal storage workflow',async()=>{
 let finish!:(value:{feedback:string})=>void;const work=new Promise<{feedback:string}>(resolve=>finish=resolve);
 const prepared=await prepareMemoryForConversation(()=>work,undefined,'我喜欢热茶，请你记住这个偏好。');
 expect(prepared?.feedback).toContain('我喜欢热茶');
 expect(prepared?.feedback).not.toMatch(/回执|保存结果|写入|后台|审核|原话已保留/);
 expect(prepared?.feedback).toMatch(/还不能|尚不能|还没|尚未/);
 finish({feedback:'这件事我已经记下了。'});await prepared?.completion;
});
it.each([{failed:1},{rejected:1},{existing:1},{written:1,failed:1}])('speaks a truthful role-compatible receipt before TTS: %j',async counts=>{
 async function* deltas(){yield '用户，我已经保存到长期记忆里了。';}
 const speech:string[]=[];const receipt=memoryWriteReceipt(counts);
 const reply=await streamVoiceReply({deltas:deltas(),confirmMemoryAcknowledgement:async()=>receipt,
  synthesize:async text=>{speech.push(text);return Buffer.from([0,0]);},onAudio:()=>{}});
 expect(reply.text).not.toMatch(/记忆库|长期记忆|回执|审核|写入|已有记录|保存失败|未能确认保存/);
 expect(reply.text).toMatch(/我|用户/);expect(speech.join('')).toBe(reply.text);
 if(counts.failed||counts.rejected)expect(reply.text).toMatch(/没能|没有|还不能|尚未/);
 if(counts.written)expect(reply.text).toContain('1');
});
