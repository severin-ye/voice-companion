import { describe, expect, it } from 'vitest';
import { streamVoiceReply } from '../server/voice/reply-stream.js';

async function render(user: string | undefined, text: string, signal?: AbortSignal) {
  const audio: Array<{ text: string; sourceOffsets: number[] }> = [];
  const display: string[] = [];
  const result = await streamVoiceReply({ currentUserText: user,
    deltas: (async function* () { yield* text; })(), signal,
    synthesize: value => Buffer.from(value), onAudio: chunk => { audio.push(chunk); },
    onTextDelta: (_delta, value) => { display.push(value); },
  });
  return { result, audio, display };
}

describe('voice answer opening', () => {
  it('removes only an empty apology after an explicit correction before all projections', async () => {
    const { result, audio, display } = await render('我说的是茶，不是咖啡。', '是我答偏了。你喜欢红茶。');
    expect(result.text).toBe('你喜欢红茶。');
    expect(display.at(-1)).toBe(result.text);
    expect(audio.map(chunk => chunk.text).join('')).toBe(result.text);
    expect(audio[0].sourceOffsets).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it('moves the definition before a naming-only preface without dropping facts', async () => {
    expect((await render('请解释一下响应延迟是什么意思。', '它没有统一的术语。响应延迟是指请求到响应的时间。')).result.text)
      .toBe('响应延迟是指请求到响应的时间。它没有统一的术语。');
  });
  it('moves a definite answer before a naming/framework preface with all facts and offsets retained', async () => {
    const prefix = '官方文档没有固定术语，它把延迟拆成几个可测量阶段。';
    const definition = '最贴近这个问题的是响应延迟：从用户语音结束，到助手开始发声。';
    const text = definition + prefix + '最后可以逐段测量。';
    const result = await render('请解释语音响应延迟是什么意思。', prefix + definition + '最后可以逐段测量。');
    expect(result.result.text).toBe(text);
    expect(result.audio.map(chunk => chunk.text).join('')).toBe(text);
    expect(result.display.at(-1)).toBe(text);
    for (const chunk of result.audio) {
      expect(chunk.sourceOffsets.map(offset => text[offset - 1]).join('')).toBe(chunk.text);
    }
  });
  it.each(['请指一下屏幕。', '它并不是指响应时间。', '它指请求到响应的时间吗？', '不要把它定义为响应时间。',
    '我用手指轻轻敲了敲桌面。', '我从门边走到桌边。', '于是我从门边走到桌边。'])('does not promote instructions, physical narration, negation or questions: %s', async second => {
    const text = '它没有统一术语。' + second + '真正的定义稍后解释。';
    expect((await render('解释这个延迟是什么意思。', text)).result.text).toBe(text);
  });
  it('reorders a character stream containing short term quotes, inline bold and term parentheses', async () => {
    const first = '用户，某项目官方文档里没有单独一条叫“语音响应延迟”的固定术语，它把延迟拆成几个可测量阶段。';
    const second = '最贴近“语音响应延迟”的是 **audible response latency（可听响应延迟）**：从用户语音结束，到用户第一次听到回应。';
    const expected = second + first;
    const actual = await render('请解释语音响应延迟的定义。', first + second);
    const baseline = await render(undefined, expected);
    expect(actual.result.text).toBe(expected);
    expect(actual.display.at(-1)).toBe(expected);
    expect(actual.audio.map(chunk => chunk.text)).toEqual(baseline.audio.map(chunk => chunk.text));
    expect(actual.audio.map(chunk => chunk.sourceOffsets)).toEqual(baseline.audio.map(chunk => chunk.sourceOffsets));
  });
  it.each([
    '官方文档说“没有统一术语。不要误引”。响应延迟是指请求到响应的时间。',
    '它没有“统一术语。响应延迟是指请求到响应的时间。',
    '它没有统一术语。**响应延迟是指请求到响应的时间。',
    '它没有统一术语。```响应延迟是指请求到响应的时间。```',
  ])('keeps ambiguous quotation and code formatting in original order', async text => {
    const expected = await render(undefined, text);
    expect((await render('解释语音响应延迟的定义。', text)).result.text).toBe(expected.result.text);
  });
  it.each([
    ['我说的是茶，不是咖啡。', '食谱是我推荐的。下一次改用清淡食谱。'],
    ['解释响应延迟是什么意思。', '我没有读到官方资料。只能解释一般含义。'],
    ['解释响应延迟是什么意思。', '它没有统一术语，但通常指请求到响应的时间。后续。'],
    ['有没有固定术语？', '它没有统一的术语。可以描述为响应延迟。'],
    ['逐字朗读：我说的是茶，不是咖啡。', '是我答偏了。你喜欢红茶。'],
    ['翻译：解释响应延迟是什么意思。', '它没有统一的术语。后续。'],
    ['我说的是茶，不是咖啡。', '<voice>轻声</voice>是我答偏了。你喜欢红茶。'],
    ['讲个故事。', '是我答偏了。她轻声说道。'],
    [undefined, '是我答偏了。你喜欢红茶。'],
  ])('preserves substantive or uncertain content (%s)', async (user, text) => {
    const expected = text.startsWith('<voice>') ? '（轻声）' + text.slice('<voice>轻声</voice>'.length) : text;
    expect((await render(user, text)).result.text).toBe(expected);
  });
  it('restores a removed opening when no readable answer follows', async () => {
    expect((await render('我说的是茶，不是咖啡。', '是我答偏了。 ……')).result.text).toBe('是我答偏了。 ……');
  });
  it.each([
    '它没有统一的术语。',
    '它没有统一的术语。我还没找到可用资料。',
    '它没有统一的术语。这是一般框架。它指第三句话才给出的定义。',
    '它没有统一的术语。' + '很长'.repeat(260) + '从输入到输出。',
    '它没有统一的术语。<voice>轻声</voice>它指请求到响应的时间。',
    '它没有统一的术语，但通常指请求到响应的时间。另一个定义指无关内容。',
  ])('keeps uncertain or out-of-bound definition order intact', async text => {
    const baseline = await render(undefined, text);
    expect((await render('解释响应延迟是什么意思。', text)).result.text).toBe(baseline.result.text);
  });
  it('passes through a long uncertain first sentence', async () => {
    const text = '这是'.repeat(140) + '。后续。';
    expect((await render('解释这是什么意思。', text)).result.text).toBe(text);
  });
  it('preserves an opening followed only by a voice cue', async () => {
    expect((await render('我说的是茶，不是咖啡。', '是我答偏了。<voice>轻声</voice>')).result.text)
      .toBe('是我答偏了。（轻声）');
  });
  it('keeps receipt verification active after removing an apology', async () => {
    const spoken: string[] = [];
    let confirmations = 0;
    const result = await streamVoiceReply({ currentUserText: '我说的是茶，不是咖啡。',
      deltas: (async function* () { yield* '是我答偏了。你喜欢红茶。我已经记住你的偏好了。'; })(),
      confirmMemoryAcknowledgement: async () => { confirmations++; return { status: 'failed', written: 0, existing: 0,
        rejected: 0, failed: 1, cardIds: [], reasons: ['offline'] }; },
      synthesize: value => { spoken.push(value); return Buffer.from(value); }, onAudio: () => {},
    });
    expect(confirmations).toBe(1);
    expect(result.text).not.toContain('答偏');
    expect(result.text).not.toContain('已经记住');
    expect(spoken.join('')).toContain('这次没能记下');
  });
  it('does not release the cached opening or a rejected tail', async () => {
    const emitted: string[] = [];
    await expect(streamVoiceReply({ currentUserText: '我说的是茶，不是咖啡。',
      deltas: (async function* () { yield* '是我答偏了。The request was rejected because it was considered high risk'; })(),
      synthesize: value => { emitted.push(value); return Buffer.from(value); }, onAudio: () => {},
      onTextDelta: delta => { emitted.push(delta); },
    })).rejects.toThrow('上游安全策略拒绝');
    expect(emitted).toEqual([]);
  });
  it('does not replay a cached sentence after cancellation', async () => {
    const controller = new AbortController();
    const audio: string[] = [];
    await expect(streamVoiceReply({ currentUserText: '我说的是茶，不是咖啡。',
      deltas: (async function* () { yield '是我答偏了。'; controller.abort(); })(), signal: controller.signal,
      synthesize: value => { audio.push(value); return Buffer.from(value); }, onAudio: () => {},
    })).rejects.toThrow();
    expect(audio).toEqual([]);
  });
});
