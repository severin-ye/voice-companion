import { describe, expect, it, vi } from 'vitest';
import { isExplicitMemoryRequest, isMemoryStatusQuestion } from '../server/memory/rules.js';
import { guardMemoryAcknowledgements } from '../shared/memory-ack.js';

async function* chars(text:string) { yield* [...text]; }
async function collect(source:AsyncIterable<string>) { let text='';for await(const part of source)text+=part;return text; }

describe('new instructions and read-only status are different acts',()=>{
 it.each(['你要记住我的便签是蓝色的，知道吗？','以后记住我喜欢清淡的菜，明白了吗？','记住明天先讲结论，好吗？'])(
  'does not route a new imperative to the previous receipt: %s',text=>{
   expect(isMemoryStatusQuestion(text)).toBe(false);
   expect(isExplicitMemoryRequest(text)).toBe(true);
  });
 it.each(['刚才那条记住了吗？','你已经保存成功了吗？','保存状态怎么样？','你有没有记住我的便签颜色？'])(
  'keeps genuine checks read-only: %s',text=>expect(isMemoryStatusQuestion(text)).toBe(true));
});

describe('a memory guard must keep sentence boundaries',()=>{
 it.each(['这件事我现在记下了。','用户这句话，我现在已经记下了。','<action>轻轻点头，放下杯子</action>这件事我现在记住了。'])(
  'replaces the complete claiming clause, not just its final verb: %s',async original=>{
   const text=await collect(guardMemoryAcknowledgements(chars(original),async()=>({status:'failed',written:0,existing:0,rejected:0,failed:1,cardIds:[],reasons:[]})));
   expect(text).not.toContain('现在这次');expect(text).not.toContain('记下了');expect(text).not.toContain('记住了');
   expect(text).toContain('这次没能记下');
   if(original.startsWith('<action>'))expect(text).toContain('<action>轻轻点头，放下杯子</action>');
 });
 it('cannot splice a receipt into a previously streamed sentence prefix',async()=>{
  const failed={status:'empty' as const,written:0,existing:0,rejected:0,failed:0,cardIds:[],reasons:[]};
  const text=await collect(guardMemoryAcknowledgements(chars('谢谢你还肯这样跟我说话，我已经记住了。'),async()=>failed));
  expect(text).not.toContain('跟这次');
  expect(text).toContain('谢谢你还肯这样跟我说话');
  expect(text).toContain('还没能确定这次要记下的具体事情');
 });
 it('does not send everyday affection to a memory completion judge',async()=>{
  const assess=vi.fn(async()=>true);
  const original='谢谢你还肯这样跟我说话，我会记着这份心意。';
  const text=await collect(guardMemoryAcknowledgements(chars(original),undefined,assess));
  expect(text).toBe(original);
  expect(assess).not.toHaveBeenCalled();
 });
 it.each(['用户若愿意说，我就把这件事存入记忆库。','我想把这件事保存到长期记忆。'])(
  'does not turn a future intention into a completed write: %s',async original=>{
   const assess=vi.fn(async()=>true),confirm=vi.fn();
   expect(await collect(guardMemoryAcknowledgements(chars(original),confirm,assess))).toBe(original);
   expect(assess).not.toHaveBeenCalled();expect(confirm).not.toHaveBeenCalled();
  });
 it('still protects an actual completion after an unrelated conditional clause',async()=>{
  const confirm=vi.fn(async()=>({status:'failed' as const,written:0,existing:0,rejected:0,failed:1,cardIds:[],reasons:[]}));
  const text=await collect(guardMemoryAcknowledgements(chars('如果用户不放心，我已经保存到长期记忆了。'),confirm));
  expect(confirm).toHaveBeenCalledOnce();expect(text).not.toContain('已经保存');
 });
 it.each(['我希望你放心，这条保存成功。','以后我会继续陪你，这条保存成功。','我希望你放心这条保存成功。'])(
  'does not let unrelated intentions waive an actual storage assertion: %s',async original=>{
   const assess=vi.fn(async()=>true),confirm=vi.fn(async()=>({status:'empty' as const,written:0,existing:0,rejected:0,failed:0,cardIds:[],reasons:[]}));
   const text=await collect(guardMemoryAcknowledgements(chars(original),confirm,assess));
   expect(text).not.toContain('保存成功');expect(confirm).toHaveBeenCalledOnce();
  });
 it.each(['这条保存成功。','这条已收进长期记忆。','这条已录入记忆库。'])(
  'uses authoritative feedback for less common storage assertions: %s',async original=>{
   const text=await collect(guardMemoryAcknowledgements(chars(original),undefined,async()=>true,{feedback:'本次没有保存。'}));
   expect(text).not.toContain(original);expect(text).toContain('本次没有保存。');
  });
 it('uses a supplied authoritative receipt without another serial model assessment',async()=>{
  const assess=vi.fn(async()=>true);
  const feedback='记忆仍在处理，尚未确认保存结果。';
  const text=await collect(guardMemoryAcknowledgements(chars('我已经记住了。'),undefined,assess,{feedback}));
  expect(assess).not.toHaveBeenCalled();
  expect(text).toContain(feedback);
  expect(text).not.toContain('已经记住');
 });
});
