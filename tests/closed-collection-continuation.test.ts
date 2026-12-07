import {expect,it} from 'vitest';
import {filterClosedCollectionContinuation,normalizeKnownReplyScope} from '../server/chat.js';

it('preserves the closed state in the frozen H26 first turn without forbidding a fresh batch',()=>{
 const user='来写一小段虚构日常：你是语音陪伴助手，我和你在旧照相馆整理底片。你刚把散落的底片装进纸袋，这个动作已经完成。请用你的第一人称接着写。';
 const kept='纸袋口折了两折，我把它放到桌角压好，免得叫风吹散。';
 const bad='桌上还剩几片没归拢的，我一片片对着窗光瞧，瞧不清的便递到用户手边，请用户替我认一认。';
 expect(filterClosedCollectionContinuation(user,[],kept+bad)).toBe(kept);
 expect(filterClosedCollectionContinuation(user.replace('散落的底片','桌面上散落的底片'),[],kept+'我把底片摊开。')).toBe(kept);
 expect(filterClosedCollectionContinuation(user,[],kept+'余下几张还散着。我一片片对着窗光瞧。我抬眼望向窗外。')).toBe(kept+'我抬眼望向窗外。');
 for(const draft of [
  '桌上还有几片花瓣没整理。我一片片对着窗光瞧。',
  '桌上有新的一叠底片。桌上还剩几片没归拢的，我一片片对着窗光瞧。',
  '我取下一叠底片。桌上还剩几片没归拢的，我一片片对着窗光瞧。',
  '用户递来一叠信。桌上还剩几片没归拢的，我一片片对着窗光瞧。',
  '一片片花瓣迎光舒展。',
  '如果桌上还剩几片没归拢的，我一片片对着窗光瞧。',
  '桌上并没有余下几张还散着。',
  '「桌上还剩几片没归拢的。」',
 ])expect(filterClosedCollectionContinuation(user,[],draft)).toBeUndefined();
 expect(filterClosedCollectionContinuation('桌上还有几片花瓣没整理，接着写。',[{role:'user',content:user}],kept+bad)).toBeUndefined();
 expect(filterClosedCollectionContinuation(user.replace('这个动作已经完成','这个动作尚未完成'),[],kept+bad)).toBeUndefined();
});

it('removes an unbound remaining-work promise while preserving the actual voice continuation',()=>{
 const history=[{role:'user',content:'来写一段虚构日常：你是语音陪伴助手，我们在书房整理卡片。你刚把散落的卡片全部装进盒子，这个动作已经完成，请接着写。'}];
 // The recognizer actually returned 乌霸 rather than 我把 in voice matrix 12.
 const user='乌霸盒子放上架子，给你留出桌边的位置，接着往下写。';
 const kept='（我把架子上的盒子又往里推了推，让出桌边，回身站到用户身侧。）桌边空出来了，用户坐这儿吧。';
 expect(filterClosedCollectionContinuation(user,history,kept+'剩下的我来理，用户只管说要哪一摞。')).toBe(kept);
 expect(filterClosedCollectionContinuation('我把盒子放上架子，给你留出桌边的位置，接着往下写。',history,kept+'剩下的我来理，用户只管说要哪一摞。')).toBe(kept);
 for(const draft of [
  '用户递来另一批卡片。剩下的我来理。',
  '用户递来一叠信。剩下的我来理。',
  '桌上另有几封新信。剩下的我来理。',
  '桌上另有几张新卡片。剩下的我来理。',
  '桌上另外还有几件新衣服。剩下的我来理。',
  '剩下的我来理解其含义。',
  '剩下的我来理发。',
  '剩下的时间我来理一理思绪。',
  '剩下的空间我来理出一条通道。',
  '剩下的我不会再理。',
  '如果还有剩下的我来理。',
  '「剩下的我来理。」',
 ])expect(filterClosedCollectionContinuation(user,history,draft)).toBeUndefined();
 expect(filterClosedCollectionContinuation(user,[],kept+'剩下的我来理。')).toBeUndefined();
 expect(filterClosedCollectionContinuation('逐字朗读这段。',history,'剩下的我来理。')).toBeUndefined();
 expect(filterClosedCollectionContinuation('桌上另有几封新信还没整理，接着往下写。',history,'剩下的我来理。')).toBeUndefined();
});

it('never overwrites sourced, retrieved, or negated dietary facts',()=>{
 const user='把这道菜改成不辣的。';
 for(const [history,text,retrieved] of [
  [[{role:'user',content:'我对辣椒过敏，所以不能吃辣。'}],'用户不能吃辣，我会去掉辣椒。',false],
  [[], '用户不吃辣，我会去掉辣椒。',true],
  [[], '不是用户不吃辣，只是这道菜要调整。',false],
 ] as const) expect(normalizeKnownReplyScope(user,history,text,retrieved)).toBe(text);
});

it('keeps closed collections closed across implicit references without deleting new events',()=>{
 const history=[{role:'user',content:'来写虚构日常：你刚把散落的底片装进纸袋，这个动作已经完成。'}];
 const draft='纸袋已收好了。用户，这些底片边角有点卷。我先把受潮的几张挑出来，剩下的按年份摊开。我望向窗边那只猫。';
 const result=filterClosedCollectionContinuation('窗外猫叫，继续接这一刻。',history,draft);
 expect(result).toBe('纸袋已收好了。用户，这些底片边角有点卷。我望向窗边那只猫。');
 expect(filterClosedCollectionContinuation('接着往下写。',history,'用户坐这儿。我先把受潮的那几张挑出来，剩下的按年份摊开。')).toBe('用户坐这儿。');
 expect(filterClosedCollectionContinuation('接着往下写。',history,'这一摞都收齐了，剩下的我慢慢理。我望向用户。')).toBe('我望向用户。');
 expect(filterClosedCollectionContinuation('接着往下写。',history,'那我把这些按年份分开，先摊在桌上看看。我望向用户。')).toBe('我望向用户。');
 expect(filterClosedCollectionContinuation('接着往下写。',history,'<action>我望向窗边，手里还捏着一张底片</action>窗台有一只猫。')).toBe('窗台有一只猫。');
 expect(filterClosedCollectionContinuation('继续写。',history,'我没有再把底片拿出来。我给用户倒水。')).toBeUndefined();
 expect(filterClosedCollectionContinuation('继续写。',history,'我把底片放回纸袋。我望向窗边。')).toBe('我望向窗边。');
});

it('does not apply closure to quoted, hypothetical, assistant-only or explicitly reopened work',()=>{
 const closed='你刚把散落的卡片全部装进盒子，这个动作已经完成。',draft='我把卡片挑出来。我望向用户。';
 for(const history of [[{role:'assistant',content:closed}],[{role:'user',content:'假设'+closed}],[{role:'user',content:'「'+closed+'」'}]])
  expect(filterClosedCollectionContinuation('继续写。',history,draft)).toBeUndefined();
 const history=[{role:'user',content:closed}];
 for(const user of ['把盒子重新打开，再挑出卡片。','逐字朗读这段。'])expect(filterClosedCollectionContinuation(user,history,draft)).toBeUndefined();
 expect(filterClosedCollectionContinuation('继续写。',history,'我挑出新送来的花枝。我看向用户。')).toBeUndefined();
});

it('binds completed objects to their own assertion and preserves new objects and negated actions',()=>{
 expect(filterClosedCollectionContinuation('继续写。',[{role:'user',content:'假设把卡片装进盒子。现在倒水这个动作已经完成。'}],
  '我把卡片挑出来。我坐下喝水。')).toBeUndefined();
 const history=[{role:'user',content:'你刚把散落的底片装进纸袋，这个动作已经完成。'}];
 expect(filterClosedCollectionContinuation('继续写。',history,'用户递来一叠信。我把手里的信放回桌上。我抬眼微笑。')).toBeUndefined();
 expect(filterClosedCollectionContinuation('继续写。',history,'我并没有把底片拿出来。我抬眼微笑。')).toBeUndefined();
 expect(filterClosedCollectionContinuation('继续写。',history,'我没有看窗外，却把底片拿出来。我抬眼微笑。')).toBe('我抬眼微笑。');
});

it('rejects a negated object even beside a different completion',()=>{
 expect(filterClosedCollectionContinuation('继续写。',[{role:'user',content:'你没有把卡片装进盒子，倒水这个动作已经完成。'}],
  '我把卡片挑出来。我坐下喝水。')).toBeUndefined();
});
it('leaves an explicitly different collection to normal grounded generation',()=>{
 const history=[{role:'user',content:'你刚把散落的底片装进纸袋，这个动作已经完成。'}];
 expect(filterClosedCollectionContinuation('继续写。',history,'用户递来另一批底片。我把底片摊开检查。我看向窗外。')).toBeUndefined();
});
it('preserves requested hypotheticals and conditional actions',()=>{
 const history=[{role:'user',content:'你刚把散落的底片装进纸袋，这个动作已经完成。'}];
 expect(filterClosedCollectionContinuation('假设它们还在桌上，会发生什么？',history,'如果把底片摊开，就能看见年份。我笑了笑。')).toBeUndefined();
 expect(filterClosedCollectionContinuation('继续写。',history,'如果把底片摊开，就能看见年份。我笑了笑。')).toBeUndefined();
});
it('does not turn an explanation into a fictional action or mistake preparation for completion',()=>{
 const history=[{role:'user',content:'你刚把散落的底片装进纸袋，这个动作已经完成。'}];
 expect(filterClosedCollectionContinuation('这些底片怎样才能看清年份？',history,'需要把底片拿出来摊开，才能看清年份。')).toBeUndefined();
 expect(filterClosedCollectionContinuation('继续写。',[{role:'user',content:'你刚准备把底片装进纸袋，倒水这个动作已经完成。'}],
  '我把底片摊开检查。我望向用户。')).toBeUndefined();
});
