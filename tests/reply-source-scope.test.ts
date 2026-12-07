import {expect,it} from 'vitest';
import {contextualNoSpiceAdjustment,normalizeKnownReplyScope,missingPuzzlePrelude,selectiveReplyBuffer} from '../server/chat.js';
it('omits only the already-known water-state paraphrase before a requested next action',()=>{
 expect(normalizeKnownReplyScope('水已经烧好了，茶叶也放好了，请从下一步接着说。',[],'水开了，先把杯子温热。')).toBe('先把杯子温热。');
 expect(normalizeKnownReplyScope('水已经烧好了，茶叶也放好了，请从下一步接着说。',[],'水开了，茶叶也备好了。先把杯子温热。')).toBe('先把杯子温热。');
 expect(normalizeKnownReplyScope('水已经烧好了，茶叶也放好了，请从下一步接着说。',[],'茶叶也备好了，我先把杯子温热。')).toBe('我先把杯子温热。');
 expect(normalizeKnownReplyScope('水已经烧好了，茶叶放在桌边，请从下一步接着说。',[],'茶叶也备好了，先把杯子温热。')).toBe('茶叶也备好了，先把杯子温热。');
 expect(normalizeKnownReplyScope('茶叶也放好了，下一步呢？',[],'茶叶也备好了。')).toBe('茶叶也备好了。');
 for(const user of ['水还没有烧好，接下来呢？','水已经烧好了吗，接下来呢？','假设水已经烧好了，接下来呢？','汤已经烧好了，接下来呢？','逐字朗读：水已经烧好了，接下来。'])
  expect(normalizeKnownReplyScope(user,[],'水开了，先把杯子温热。')).toBe('水开了，先把杯子温热。');
 expect(normalizeKnownReplyScope('水已经烧好了，下一步呢？',[],'水开了还要再煮两分钟，之后关火。')).toBe('水开了还要再煮两分钟，之后关火。');
});
const recipeHistory=[{role:'user',content:'你刚给出的食谱有辣椒。'},{role:'assistant',content:'你选的食谱太辣。'}];
it('acts on an explicit recipe correction without claiming a permanent user preference',()=>{
 const result=contextualNoSpiceAdjustment('食谱是你推荐的，请你调整成不辣的。',recipeHistory)!;
 expect(result).toContain('去掉已提到的辣椒');expect(result).toContain('若还有');expect(result).toContain('没有完整食谱');expect(result).not.toContain('用户不吃辣');
 expect(contextualNoSpiceAdjustment('食谱是你推荐的，请你调整成不辣的，然后查明天天气。',recipeHistory)).toBeUndefined();
 expect(contextualNoSpiceAdjustment('食谱是你推荐的，请你调整成不辣的。',[{role:'user',content:'食谱里没有辣椒。'}])).toBeUndefined();
 // Dietary facts are not rewritten by a textual scope substitution.
 expect(normalizeKnownReplyScope('把这道菜调整成不辣的。',recipeHistory,'不是用户不吃辣。')).toBe('不是用户不吃辣。');
 expect(normalizeKnownReplyScope('这道菜改成不辣的。',[{role:'user',content:'我不吃辣。'}],'用户不吃辣。')).toBe('用户不吃辣。');
});
it('marks new imagery as current imagination instead of recollecting an unprovided past story',()=>{
 const history=[{role:'user',content:'我们刚编了一个在海边的故事。'}],text='海边的故事，我记得的——用户和我坐在沙上。';
 expect(normalizeKnownReplyScope('现实里我现在在图书馆，轻声说些安静的。',history,text)).toBe('海边的故事，我此刻想到一幅新画面——用户和我坐在沙上。');
 for(const user of ['逐字朗读这段','你记得刚才的故事吗'])expect(normalizeKnownReplyScope(user,history,text)).toBe(text);
 expect(normalizeKnownReplyScope('安静聊聊',history,text,true)).toBe(text);
 expect(normalizeKnownReplyScope('安静聊聊',[...history,{role:'assistant',content:'我们在故事里坐在沙上。'}],text)).toBe(text);
});
it('states the missing-puzzle scope without replacing the requested general method',async()=>{
 expect(missingPuzzlePrelude('数独第一步怎么试？')).toContain('未见具体盘面');expect(missingPuzzlePrelude('数独是什么')).toBe('');
 expect(missingPuzzlePrelude('数独下一步怎么试？',[{role:'user',content:'第一行是5，3，空，空，7。'}])).toBe('');
 const b=selectiveReplyBuffer({user:'数独第一步怎么试？',signal:new AbortController().signal,edit:async()=>undefined});b.push('先找只剩一个空格的行。');
 expect(await b.finish('先找只剩一个空格的行。')).toBe('未见具体盘面，我先说通用起手法：先找只剩一个空格的行。');
});
it('starts requested topics and next steps with content, preserving literal text and substantive clauses',()=>{
 expect(normalizeKnownReplyScope('你主动聊个轻松的话题。',[],'我先起个头：假如只留一只箱子，用户会放什么？')).toBe('假如只留一只箱子，用户会放什么？');
 expect(normalizeKnownReplyScope('我已经把水烧开了，你说下一步做什么。',[],'水开了，我先温一下杯盏。')).toBe('我先温一下杯盏。');
 for(const text of ['水放凉了，我先温杯。','先温一下杯子，再稍稍晾水。'])expect(normalizeKnownReplyScope('我已经把水烧开了，你说下一步做什么。',[],text)).toBe(text);
 expect(normalizeKnownReplyScope('逐字朗读：我先起个头：聊个话题。',[],'我先起个头：聊个话题。')).toBe('我先起个头：聊个话题。');
});
