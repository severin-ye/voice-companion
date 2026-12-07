import { expect, it, vi } from 'vitest';
import { guardMemoryAcknowledgements } from '../shared/memory-ack.js';
import { memoryWriteReceipt } from '../shared/memory-write.js';
import { streamVoiceReply } from '../server/voice/reply-stream.js';
import { runChatTurn } from '../server/chat-turn.js';

const feedback = '这条还没有保存：我没确定你说的是哪个计划。你指的是回国安排吗？';
async function* chunks(text: string) { yield* [...text]; }
async function collect(stream: AsyncIterable<string>) { let text = ''; for await (const part of stream) text += part; return text; }

it('delivers required clarification even when the model never claims a memory was saved', async () => {
  const confirm = vi.fn(async () => memoryWriteReceipt({ rejected: 1 }));
  const text = await collect((guardMemoryAcknowledgements as any)(chunks('用户，慢慢说。'), confirm, undefined, { feedback }));
  expect(text).toContain(feedback);
  // Prepared feedback is already backed by a receipt; no new write is needed.
  expect(confirm).not.toHaveBeenCalled();
});

it('replaces a false success with the specific reason and only asks once', async () => {
  const text = await collect((guardMemoryAcknowledgements as any)(chunks('我已经记住了。我已经保存了。'), async () => memoryWriteReceipt({ rejected: 1 }), undefined, { feedback }));
  expect(text).not.toContain('已经记住');
  expect(text.split('你指的是回国安排吗').length - 1).toBe(1);
  expect(text).toContain('还没有保存');
});

it('puts clarification through the actual voice text and synthesis path', async () => {
  const spoken: string[] = [];
  const result = await streamVoiceReply({ deltas: chunks('用户。'), memoryFeedback: feedback,
    synthesize: async (text: string) => { spoken.push(text); return Buffer.from([1, 2]); }, onAudio: () => {},
  } as any);
  expect(result.text).toContain(feedback);
  expect(spoken.join('')).toContain('你指的是回国安排吗');
});

it('prepares the write before text generation and delivers its concrete receipt without a success claim', async () => {
  const prepare = vi.fn(async () => ({ receipt: memoryWriteReceipt({ rejected: 1 }), systemContext: '需要核对具体计划；尚未保存。', feedback }));
  const open = vi.fn(async (input: any) => {
    expect(prepare).toHaveBeenCalledOnce();
    expect(input.system).toContain('需要核对具体计划');
    return { provider: 'mimo', deltas: chunks('用户。'), metadata: { sources: [] } };
  });
  const result = await runChatTurn({ sessionId: 's', responseId: 'r', text: '记住刚才的计划', provider: 'mimo', sleepMode: true, contextRounds: 50 }, {
    prepareMemoryTurn: prepare, openStream: open, recall: async () => ({ facts: [], preferences: [] }), buildSystem: () => 'persona',
    listHistory: () => [], appendTurn: () => {}, queueExplicitMemory: () => {}, saveLatency: () => {},
  } as any);
  expect(result?.text).toContain(feedback);
  expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's', responseId: 'r' }));
});
