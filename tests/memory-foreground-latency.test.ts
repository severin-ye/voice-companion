import { describe, expect, it, vi } from 'vitest';
import { prepareMemoryForConversation } from '../server/memory-foreground.js';
import { memoryWriteReceipt } from '../shared/memory-write.js';

describe('foreground memory preparation latency boundary', () => {
  it('preserves immediately available source clarification and authoritative receipt', async () => {
    const ready = {receipt:memoryWriteReceipt({written:1}),feedback:'已保存',systemContext:'当前已确认来源'};
    expect(await prepareMemoryForConversation(async () => ready)).toBe(ready);
  });
  it('lets slow durable work continue without adding eight seconds before answering', async () => {
    let finish!: (value: {feedback:string}) => void;
    let persisted = false;
    const durable = new Promise<{feedback:string}>(resolve => {finish=resolve;}).then(value => {persisted=true;return value;});
    const prepare = vi.fn(() => durable);
    const work = prepareMemoryForConversation(prepare);
    // A turn may leave the foreground after one event-loop turn; no network result is required.
    const observed = await Promise.race([work, new Promise<'still-blocked'>(resolve => setTimeout(() => resolve('still-blocked'),100))]);
    expect(observed).not.toBe('still-blocked');
    expect(observed).toMatchObject({feedback:expect.stringContaining('暂时还不能说已经记下'),systemContext:expect.stringContaining('没有最终保存回执')});
    expect(persisted).toBe(false); expect(prepare).toHaveBeenCalledTimes(1);
    finish({feedback:'最终保存回执'});
    await expect(durable).resolves.toEqual({feedback:'最终保存回执'});
    expect(persisted).toBe(true);
  });
  it('aborts only the foreground wait and leaves the owning operation alive', async () => {
    const controller = new AbortController();
    let finish!: (value: {feedback:string}) => void;
    const durable = new Promise<{feedback:string}>(resolve => {finish=resolve;});
    const work = prepareMemoryForConversation(() => durable,controller.signal);
    controller.abort(new Error('interrupted'));
    await expect(work).rejects.toThrow('interrupted');
    finish({feedback:'独立持久回执'});
    await expect(durable).resolves.toEqual({feedback:'独立持久回执'});
  });
  it('propagates an immediately failed preparation instead of reporting success', async () => {
    await expect(prepareMemoryForConversation(async () => {throw Error('source verification failed');})).rejects.toThrow('source verification failed');
  });
});
