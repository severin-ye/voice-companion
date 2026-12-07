import {expect,it} from 'vitest';
import {normalizeKnownReplyScope} from '../server/chat.js';

it('contributes before handing an explicitly requested opening back to the user',()=>{
 const user='先聊一点具体的，不要让我先起头。';
 const draft='那我先起个头。用户有没有那种用不上、却一直没丢的小东西？我这儿有把旧木梳，齿都缺了两根，可每次收拾到它，便又放回抽屉里。用户呢，是留着，还是用不上就丢？';
 expect(normalizeKnownReplyScope(user,[],draft)).toBe('我这儿有把旧木梳，齿都缺了两根，可每次收拾到它，便又放回抽屉里。用户有没有那种用不上、却一直没丢的小东西？用户呢，是留着，还是用不上就丢？');
});
it('removes an empty period-ended announcement only when content follows',()=>{
 expect(normalizeKnownReplyScope('你先找个轻松的话题。',[],'我先开个头。我喜欢雨落在瓦上的声音。')).toBe('我喜欢雨落在瓦上的声音。');
 expect(normalizeKnownReplyScope('你先找个轻松的话题。',[],'我先开个头。')).toBe('我先开个头。');
});
it('removes unnamed chained announcements and waiting before actual content',()=>{
 expect(normalizeKnownReplyScope('你先聊点具体的，不要让我先起头。',[],'我先起个头吧——说件小事：整理旧物时最难的是决定什么该留下。')).toBe('整理旧物时最难的是决定什么该留下。');
 expect(normalizeKnownReplyScope('水开了，茶叶放好了。接下来呢？',[],'用户稍等，这泡润茶的水我会倒掉。')).toBe('这泡润茶的水我会倒掉。');
 expect(normalizeKnownReplyScope('接下来呢？',[],'用户稍等。')).toBe('用户稍等。');
 expect(normalizeKnownReplyScope('接下来呢？',[],'用户稍等一下再上车，车还没停稳。')).toBe('用户稍等一下再上车，车还没停稳。');
 expect(normalizeKnownReplyScope('逐字朗读：我先起个头吧——说件小事：接下来呢？',[],'我先起个头吧——说件小事：甲。')).toBe('我先起个头吧——说件小事：甲。');
});
it('does not rearrange ordinary questions, quoted material or dependent answers',()=>{
 for(const user of ['聊聊天。','逐字朗读这段，先聊一点具体的。'])
  expect(normalizeKnownReplyScope(user,[],'用户想聊什么？我想到一片叶子。')).toBe('用户想聊什么？我想到一片叶子。');
 for(const text of ['用户知道吗？因为雨声能让人安静。','“你还记得吗？”我念了这句话。','用户想聊什么？','<action>我笑了</action>用户想聊什么？我想到一片叶子。','用户知道吗？我也不知道答案。'])
  expect(normalizeKnownReplyScope('你先聊一点具体的。',[],text)).toBe(text);
});
