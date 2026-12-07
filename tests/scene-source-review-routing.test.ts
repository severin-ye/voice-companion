import {expect,it,vi} from 'vitest';
import {normalizeKnownReplyScope,selectiveReplyBuffer} from '../server/chat.js';

it.each([
 ['18:40 用户心思也在展品上。','18:40 用户在展厅听讲解。'],
 ['十八点四十还在展厅，到十八点五十五就已经坐在车站，这一路走得挺利落。','十八点四十用户在展厅，到十八点五十五已经坐在车站。'],
 ['用户的心思也在展品上。','用户刚才说在展厅听讲解。'],
 ['我听着呢，用户留心报站，下一站到了我再应你。','我轻声陪着，用户先留心报站。'],
 ['到站后我再提醒你。','我不能感知到站；请自己留意报站。'],
])('holds unverified personal scene/monitoring claims until existing review: %s',async(draft,corrected)=>{
 const emitted:string[]=[];const edit=vi.fn(async()=>corrected);
 const buffer=selectiveReplyBuffer({user:'轻声回应一句就行。',history:[],signal:new AbortController().signal,emit:text=>emitted.push(text),edit});
 buffer.push(draft);expect(emitted).toEqual([]);
 expect(await buffer.finish(draft)).toBe(corrected);expect(edit).toHaveBeenCalledOnce();expect(emitted.join('')).toBe(corrected);
});
it('keeps ordinary present accompaniment streaming without a needless review',async()=>{
 const edit=vi.fn(async()=>undefined),emitted:string[]=[];
 const buffer=selectiveReplyBuffer({user:'聊聊吧。',signal:new AbortController().signal,emit:text=>emitted.push(text),edit});
 buffer.push('我陪用户安静坐会儿。');expect(emitted).toEqual(['我陪用户安静坐会儿。']);
 await buffer.finish('我陪用户安静坐会儿。');expect(edit).not.toHaveBeenCalled();
});
it('does not infer travel manner merely from two recorded timestamps',()=>{
 const user='同一天18:40我在展厅听讲解；18:55我已经在车站坐着等车，按顺序聊两句。';
 expect(normalizeKnownReplyScope(user,[],'十八点四十在展厅，十八点五十五已到车站，这一路走得挺利落。我陪用户等车。')).toBe('十八点四十在展厅，十八点五十五已到车站。我陪用户等车。');
 expect(normalizeKnownReplyScope(user,[],'两个地方只隔了一刻钟，走得挺利落。')).toBe('两个地方只隔了一刻钟。');
 const text='十八点四十在展厅，十八点五十五已到车站，这一路走得挺利落。';
 for(const request of ['逐字朗读18:40到18:55这段话。','编个18:40到18:55的故事。','如果我18:40离开，18:55到站呢？'])expect(normalizeKnownReplyScope(request,[],text)).toBe(text);
 expect(normalizeKnownReplyScope(user+'我走得挺利落。',[],text)).toBe(text);
 expect(normalizeKnownReplyScope(user,[],'我跟在用户身侧，走得很慢。')).toBe('我跟在用户身侧，走得很慢。');
});
