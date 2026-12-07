import { expect, it, vi } from 'vitest';
import { runAgentConversation } from '../server/agent/conversation.js';
it('keeps history as context and retains local memory without public search capability', async () => {
    const memory = vi.fn().mockResolvedValue({ status: 'ok', data: ['喜欢绿茶'] });
    const model = vi.fn().mockResolvedValueOnce({ tool_calls: [{ id: 'm', type: 'function', function: { name: 'query_memory', arguments: JSON.stringify({ query: '茶', topK: 3 }) } }] }).mockResolvedValueOnce({ content: '喜欢绿茶。' });
    const result = await runAgentConversation({ requested: 'deepseek', system: '人设', user: '我喜欢什么茶', history: [{ role: 'user', content: '搜索新闻' }], webSearch: false, env: {}, agent: { queryMemory: memory } }, 'deepseek', model);
    expect(result.text).toContain('绿茶');
    expect(result.search).toBeUndefined();
    expect(memory).toHaveBeenCalledOnce();
    expect(model.mock.calls[0][1].map((tool: any) => tool.function.name)).toEqual(['query_memory']);
    expect(model.mock.calls[0][0].filter((message: any) => message.role === 'user').at(-1).content).toBe('我喜欢什么茶');
});

it.each(['你记得我在哪个大学吗？','还记得我之前说过的学校吗？','假如我忘了，你记得我的学校吗？'])('executes memory recall before accepting a no-tool answer: %s', async user => {
 const memory=vi.fn().mockResolvedValue({status:'ok',data:{sources:[{memory:'用户就读海城大学。'}]}});
 const model=vi.fn().mockImplementation(async (messages:any[]) => messages.some(m=>m.role==='tool') ? {content:'记录显示你就读海城大学。'} : {content:'我没有相关记忆。'});
 const result=await runAgentConversation({requested:'deepseek',system:'',user,webSearch:false,env:{},agent:{queryMemory:memory}},'deepseek',model);
 expect(memory).toHaveBeenCalledOnce();expect(result.text).toContain('海城大学');
});
it('does not recall for ordinary chat',async()=>{
 const memory=vi.fn();const model=vi.fn().mockResolvedValue({content:'你好。'});
 await runAgentConversation({requested:'deepseek',system:'',user:'你好',webSearch:false,env:{},agent:{queryMemory:memory}},'deepseek',model);
 expect(memory).not.toHaveBeenCalled();expect(model).toHaveBeenCalledOnce();
});

it('uses semantic obligation for a personal detail phrased without remember',async()=>{
 const memory=vi.fn().mockResolvedValue({status:'ok',data:{sources:[{memory:'海城大学'}]}});
 const model=vi.fn().mockImplementation(async(messages:any[],tools:any[])=>tools.some(t=>t.function.name==='resolve_memory_obligation') ? {tool_calls:[{id:'decision',type:'function',function:{name:'resolve_memory_obligation',arguments:'{"required":true}'}}]} : messages.some(m=>m.role==='tool') ? {content:'海城大学。'} : {content:'我不知道你在哪所大学。'});
 const result=await runAgentConversation({requested:'deepseek',system:'',user:'我在哪所大学读书？',webSearch:false,env:{},agent:{queryMemory:memory}},'deepseek',model);
 expect(memory).toHaveBeenCalledOnce();expect(result.text).toContain('海城大学');
});
it.each(['empty','error','unavailable'] as const)('reports %s rather than inventing a recalled school',async status=>{
 const memory=vi.fn().mockResolvedValue({status,data:{sources:[]}});const model=vi.fn().mockResolvedValue({content:'你在不存在大学。'});
 const result=await runAgentConversation({requested:'deepseek',system:'',user:'你记得我的学校吗？',webSearch:false,env:{},agent:{queryMemory:memory}},'deepseek',model);
 expect(memory).toHaveBeenCalledOnce();expect(result.text).not.toContain('不存在大学');expect(result.text).toContain(status==='empty'?'没有找到匹配':'未能成功');
});
it('does not send a true hypothetical identity to real memories',async()=>{
 const memory=vi.fn();const model=vi.fn().mockImplementation(async(_messages:any[],tools:any[])=>tools.some(t=>t.function.name==='resolve_memory_obligation') ? {tool_calls:[{id:'decision',type:'function',function:{name:'resolve_memory_obligation',arguments:'{"required":false}'}}]} : {content:'可以从课程设置开始了解。'});
 await runAgentConversation({requested:'deepseek',system:'',user:'假设我在海城大学读书，我怎么选课？',webSearch:false,env:{},agent:{queryMemory:memory}},'deepseek',model);expect(memory).not.toHaveBeenCalled();
});
it.each(['empty','error','unavailable']as const)('protects semantically required recall after %s',async status=>{
 const memory=vi.fn().mockResolvedValue({status,data:{sources:[]}});
 const model=vi.fn().mockImplementation(async(_m:any[],tools:any[])=>tools.some(t=>t.function.name==='resolve_memory_obligation')?{tool_calls:[{id:'decision',type:'function',function:{name:'resolve_memory_obligation',arguments:'{"required":true}'}}]}:{content:'你就读不存在大学。'});
 const result=await runAgentConversation({requested:'deepseek',system:'',user:'我在哪所大学读书？',webSearch:false,env:{},agent:{queryMemory:memory}},'deepseek',model);
 expect(memory).toHaveBeenCalledOnce();expect(result.text).not.toContain('不存在大学');
});
it('resolves a private followup from history before accepting a no-memory answer',async()=>{
 const memory=vi.fn().mockResolvedValue({status:'ok',data:{sources:[{memory:'用户就读海城大学。'}]}});
 const model=vi.fn().mockImplementation(async(messages:any[],tools:any[])=>tools.some(t=>t.function.name==='resolve_memory_obligation')?{tool_calls:[{id:'decision',type:'function',function:{name:'resolve_memory_obligation',arguments:'{"required":true,"query":"我的大学校名"}'}}]}:messages.some(m=>m.role==='tool')?{content:'海城大学。'}:{content:'我没有相关记忆。'});
 const result=await runAgentConversation({requested:'deepseek',system:'',user:'校名是什么？',history:[{role:'user',content:'我们说说我的大学。'},{role:'assistant',content:'你想了解哪一方面？'}],webSearch:false,env:{},agent:{queryMemory:memory}},'deepseek',model);
 expect(memory).toHaveBeenCalledOnce();expect(memory.mock.calls[0][0]).toBe('我的大学校名');expect(result.text).toContain('海城大学');
});
