import { expect, it, vi } from 'vitest';
import { runAgentConversation } from '../server/agent/conversation.js';

it.each(['你的家乡在哪里', '你是哪里人', '说说你的身世'])('recalls confirmed role background with no history: %s', async user => {
    const memory = vi.fn().mockResolvedValue({ status: 'ok', data: { sources: [{ memory: '角色来自示例故乡。' }] } });
    const model = vi.fn().mockImplementation(async (messages: any[]) => messages.some(message => message.role === 'tool')
        ? { content: '记录中的角色来自示例故乡。' } : { content: '我只是助手，没有家乡。' });
    const result = await runAgentConversation({ requested: 'deepseek', system: '', user, webSearch: false, env: {}, agent: { queryMemory: memory } }, 'deepseek', model);
    expect(memory).toHaveBeenCalledOnce();
    expect(memory.mock.calls[0][0]).toBe(user);
    expect(result.text).toContain('示例故乡');
    expect(model).toHaveBeenCalledTimes(2);
});

it.each(['我的家乡', '家乡'])('preserves role identity for a model query: %s', async query => {
    const memory = vi.fn().mockResolvedValue({ status: 'ok', data: [] });
    const model = vi.fn().mockResolvedValueOnce({ tool_calls: [{ id: 'role', type: 'function', function: { name: 'query_memory', arguments: JSON.stringify({ query, topK: 3 }) } }] }).mockResolvedValueOnce({ content: '已核对角色背景。' });
    await runAgentConversation({ requested: 'deepseek', system: '', user: '你的家乡在哪里', webSearch: false, env: {}, agent: { queryMemory: memory } }, 'deepseek', model);
    expect(memory.mock.calls[0][0]).toBe('你的家乡在哪里');
});

it.each(['介绍诗人的家乡文化', '假设你是来自海边的角色，说说你的身世', '把“你的家乡在哪里”翻译成英文', '要是你的家乡在海边，你会怎么描写日出', '如果你的家乡在海边呢'])('does not force recall for external knowledge or a writing premise: %s', async user => {
    const memory = vi.fn();
    const model = vi.fn().mockResolvedValue({ content: '这是一个示例介绍。' });
    await runAgentConversation({ requested: 'deepseek', system: '', user, webSearch: false, env: {}, agent: { queryMemory: memory } }, 'deepseek', model);
    expect(memory).not.toHaveBeenCalled();
});

it('preserves a mixed user and role query', async () => {
    const query = '我的家乡';
    const memory = vi.fn().mockResolvedValue({ status: 'ok', data: [] });
    const model = vi.fn().mockResolvedValueOnce({ tool_calls: [{ id: 'mixed', type: 'function', function: { name: 'query_memory', arguments: JSON.stringify({ query, topK: 3 }) } }] }).mockResolvedValueOnce({ content: '已核对双方背景。' });
    await runAgentConversation({ requested: 'deepseek', system: '', user: '我的家乡和你的家乡在哪？', webSearch: false, env: {}, agent: { queryMemory: memory } }, 'deepseek', model);
    expect(memory.mock.calls[0][0]).toBe('我的家乡和你的家乡在哪？');
});

it.each(['我马上去查记忆。', '我的故乡在示例城。'])('does not accept an unexecuted role answer: %s', async candidate => {
    const memory = vi.fn().mockResolvedValue({ status: 'empty', data: [] });
    const model = vi.fn().mockResolvedValue({ content: candidate });
    const result = await runAgentConversation({ requested: 'deepseek', system: '', user: '你的家乡在哪里', webSearch: false, env: {}, agent: { queryMemory: memory } }, 'deepseek', model);
    expect(memory).toHaveBeenCalledOnce();
    expect(result.text).toContain('没有找到匹配');
});

it.each(['error', 'unavailable'])('reports failed role recall honestly: %s', async status => {
    const memory = vi.fn().mockResolvedValue({ status });
    const model = vi.fn().mockResolvedValue({ content: '我的故乡在示例城。' });
    const result = await runAgentConversation({ requested: 'deepseek', system: '', user: '你是哪里人', webSearch: false, env: {}, agent: { queryMemory: memory } }, 'deepseek', model);
    expect(memory).toHaveBeenCalledOnce();
    expect(result.text).toContain('未能成功');
    expect(result.text).not.toContain('示例城');
});

it('retains greeting capability exclusion for role-profile text', async () => {
    const memory = vi.fn();
    const model = vi.fn().mockResolvedValue({ content: '你好。' });
    await runAgentConversation({ requested: 'deepseek', system: '', user: '你的家乡在哪里', webSearch: false, env: {}, agent: { queryMemory: memory, greeting: true } }, 'deepseek', model);
    expect(memory).not.toHaveBeenCalled();
    expect(model).toHaveBeenCalledOnce();
    expect(model.mock.calls[0][1]).toEqual([]);
});
