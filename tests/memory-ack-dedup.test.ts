import { expect, it, vi } from 'vitest';
import { guardMemoryAcknowledgements } from '../shared/memory-ack.js';
async function run(parts:string[], confirm=vi.fn(async()=>({status:'failed' as const,written:0,existing:0,rejected:0,failed:1,cardIds:[],reasons:[]}))) {
 async function* deltas(){yield* parts;}
 let result='';for await(const delta of guardMemoryAcknowledgements(deltas(),confirm))result+=delta;
 return {result,confirm};
}
it.each([false,true])('emits one failed receipt across repeated claims and source status (characters=%s)',async characters=>{
 const text='我已经记住了：用户只在周末看电影。<action>握住手</action>本轮按绿色理解，我已经保存好了，用户别担心。<voice>轻声</voice>不过这一轮没有拿到保存成功的回执，所以我不能说自己已经写进长期记忆；我已经记下了，保存状态尚未确认。';
 const {result,confirm}=await run(characters?[...text]:[text]);
 expect(result.match(/我这次没能记下/g)).toHaveLength(1);
 expect(result).toContain('用户只在周末看电影');expect(result).toContain('本轮按绿色理解');expect(result).toContain('用户别担心');
 expect(result).toContain('<action>握住手</action>');expect(result).toContain('<voice>轻声</voice>');
 expect(result).not.toMatch(/没有拿到保存成功|不能说自己已经|保存状态尚未确认|[，：；][。；]|^[，：；]/u);
 expect(confirm).toHaveBeenCalledOnce();
});
it('keeps normal repetition, quotes, historical and future wording and successful writes',async()=>{
 const text='用户只在周末看电影。用户只在周末看电影。你说“我已经保存好了”。上次我已经记下了。如果以后保存结果无法确认，就不要声称成功。我会把这些保存下来。';
 expect((await run([text])).result).toBe(text);
 const success=vi.fn(async()=>({status:'written' as const,written:2,existing:0,rejected:0,failed:0,cardIds:['a','b'],reasons:[]}));
 const saved='我已经记住了茶的偏好。我已经保存好了电影偏好。';expect((await run([saved],success as any)).result).toBe(saved);
});
it.each([false,true])('separates a factual fallback from the following preference instead of introducing it with a retry colon (%s)',async characters=>{
 const text='我已经保存好了：用户只在周末看电影。';const {result}=await run(characters?[...text]:[text]);
 expect(result).toContain('这件事，我这次没能记下。用户只在周末看电影。');expect(result).not.toMatch(/再试[:：]/u);
});
