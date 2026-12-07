import {afterEach,expect,it,vi} from 'vitest';
import {openChatStream} from '../server/chat.js';
const reply=(message:object)=>new Response(JSON.stringify({choices:[{message}]}));
afterEach(()=>vi.restoreAllMocks());
it('forces semantic recall obligation through the real model adapter before publishing text',async()=>{
 const memory=vi.fn(async()=>({status:'ok' as const,data:{sources:[{memory:'用户就读海城大学。'}]}}));
 vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,init)=>{
  const body=JSON.parse(String(init?.body));
  if(body.tools?.[0]?.function.name==='resolve_memory_obligation'){
   expect(body.tool_choice).toEqual({type:'function',function:{name:'resolve_memory_obligation'}});
   return reply({tool_calls:[{id:'obligation',type:'function',function:{name:'resolve_memory_obligation',arguments:'{"required":true}'}}]});
  }
  return reply({content:body.messages.some((m:any)=>m.role==='tool')?'记录显示你就读海城大学。':'我不知道你在哪所大学。'});
 });
 const stream=await openChatStream({requested:'deepseek',system:'',user:'我在哪所大学读书？',webSearch:false,env:{DEEPSEEK_API_KEY:'stub'},agent:{queryMemory:memory}});
 let visible='';for await(const delta of stream.deltas)visible+=delta;
 expect(memory).toHaveBeenCalledOnce();expect(visible).toBe('记录显示你就读海城大学。');
});

it('recalls role background through the common text and voice-transcript model transport',async()=>{
 const memory=vi.fn(async(_query:string,_topK:number,_signal:AbortSignal)=>({status:'ok' as const,data:{sources:[{memory:'角色来自示例故乡。'}]}}));
 vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,init)=>{
  const body=JSON.parse(String(init?.body));
  expect(body.tools?.[0]?.function.name).not.toBe('resolve_memory_obligation');
  return reply({content:body.messages.some((m:any)=>m.role==='tool')?'角色来自示例故乡。':'我只是助手，没有家乡。'});
 });
 const stream=await openChatStream({requested:'deepseek',system:'',user:'你的家乡在哪里',webSearch:false,env:{DEEPSEEK_API_KEY:'stub'},agent:{queryMemory:memory}});
 let visible='';for await(const delta of stream.deltas)visible+=delta;
 expect(memory).toHaveBeenCalledOnce();expect(memory.mock.calls[0][0]).toBe('你的家乡在哪里');expect(visible).toContain('示例故乡');
});
