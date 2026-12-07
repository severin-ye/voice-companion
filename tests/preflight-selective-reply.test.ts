import {describe,it,expect,vi} from 'vitest';
import {selectiveReplyBuffer,explicitSentenceLimit} from '../server/chat.js';

describe('selective suffix editing',()=>{
 it.each(['用户刚醒，先缓一缓。','你刚起床，喝点水。','用户睡醒了，精神好多了。','你累了，我知道。'])('holds a real user-state assertion before publishing: %s',async draft=>{
  const emit=vi.fn(),edit=vi.fn(async()=> '用户，我在。');
  const b=selectiveReplyBuffer({user:'早上好',signal:new AbortController().signal,emit,edit});
  b.push(draft);expect(emit).not.toHaveBeenCalled();
  expect(await b.finish(draft)).toBe('用户，我在。');expect(edit).toHaveBeenCalledWith('',draft);
 });
 it.each([
  {user:'我刚醒，陪我聊会儿。',history:[],draft:'用户刚醒，我陪着。'},
  {user:'接着写这个故事。',history:[{role:'user',content:'故事里我刚睡醒。'}],draft:'用户睡醒了，推窗看见故事里的海。'},
 ])('preserves source-supported states and legal fiction after checking',async({user,history,draft})=>{
  const edit=vi.fn(async()=>draft),b=selectiveReplyBuffer({user,history,signal:new AbortController().signal,edit});
  b.push(draft);expect(await b.finish(draft)).toBe(draft);expect(edit).toHaveBeenCalled();
 });
 it('holds the first sentence when the current user explicitly excludes content',async()=>{
  const emit=vi.fn(),edit=vi.fn(async()=> '绿色很合适。');
  const b=selectiveReplyBuffer({user:'不要提红色',signal:new AbortController().signal,emit,edit});
  b.push('红色很好。');expect(emit).not.toHaveBeenCalled();
  expect(await b.finish('红色很好。')).toBe('绿色很合适。');expect(edit).toHaveBeenCalledOnce();
 });
 it('keeps ordinary safe first sentence streaming and makes zero edits',async()=>{
  const emit=vi.fn(),edit=vi.fn();const b=selectiveReplyBuffer({user:'陪我说说话',signal:new AbortController().signal,emit,edit});
  b.push('用户，我在。');expect(emit).toHaveBeenCalledWith('用户，我在。');b.push('慢慢说。');
  expect(await b.finish('用户，我在。慢慢说。')).toBe('用户，我在。慢慢说。');expect(edit).not.toHaveBeenCalled();
 });
 it('edits a later source-risk suffix without rewriting the already emitted prefix',async()=>{
  const emit=vi.fn(),edit=vi.fn(async()=> '此前的摆法还不能确认。');const b=selectiveReplyBuffer({user:'谈谈这个摆法',signal:new AbortController().signal,emit,edit});
  b.push('主体保持居中。');b.push('我记得旧摆法。');expect(emit).toHaveBeenCalledTimes(1);
  expect(await b.finish('主体保持居中。我记得旧摆法。')).toBe('主体保持居中。此前的摆法还不能确认。');expect(edit).toHaveBeenCalledWith('主体保持居中。','我记得旧摆法。');
 });
 it('holds unsupported memory denial until a source edit',async()=>{
  const emit=vi.fn(),edit=vi.fn(async()=> '这次没找到旧偏好，不能确定以前是否保存。');const b=selectiveReplyBuffer({user:'以前的偏好呢',signal:new AbortController().signal,emit,edit});
  b.push('检索没找到，所以没有旧偏好。');expect(emit).not.toHaveBeenCalled();expect(await b.finish('检索没找到，所以没有旧偏好。')).toContain('不能确定');expect(edit).toHaveBeenCalledOnce();
 });
 it('preserves supported source facts and legal fiction when editor leaves them intact',async()=>{
  const draft='还记得你说过喜欢海边。故事里，一只小船驶向星海。';const edit=vi.fn(async()=>draft),b=selectiveReplyBuffer({user:'继续那个故事',signal:new AbortController().signal,edit});
  b.push(draft);expect(await b.finish(draft)).toBe(draft);expect(edit).toHaveBeenCalledOnce();
 });
 it('drops only an empty story introduction and preserves complete story',async()=>{
  const draft='我讲个短的：小舟出海。它遇见风浪。终于回到港口。';const b=selectiveReplyBuffer({user:'讲三句小故事',signal:new AbortController().signal,limit:3,edit:vi.fn()});
  expect(await b.finish(draft)).toBe('小舟出海。它遇见风浪。终于回到港口。');
 });
 it.each(['逐字','照读','朗读'])('preserves the requested literal story introduction for %s',async instruction=>{
  const draft='我讲个短的：小船出海。';
  const b=selectiveReplyBuffer({user:`用一句话${instruction}讲这个故事：${draft}`,signal:new AbortController().signal,limit:1,edit:vi.fn()});
  expect(await b.finish(draft)).toBe(draft);
 });
 it('rejects empty or over-limit edits without losing draft',async()=>{
  for(const edited of ['', '一。二。']) {const b=selectiveReplyBuffer({user:'不要讲以前的事',signal:new AbortController().signal,limit:1,edit:async()=>edited});expect(await b.finish('这次没检索到。')).toBe('这次没检索到。');}
 });
 it('parent cancellation blocks the held output',async()=>{
  const controller=new AbortController(),emit=vi.fn();const b=selectiveReplyBuffer({user:'不要遗漏',signal:controller.signal,emit,edit:async()=>{controller.abort();return '改稿。';}});
  b.push('记忆里是这样。');await expect(b.finish('记忆里是这样。')).rejects.toThrow();expect(emit).not.toHaveBeenCalled();
 });
 it('recognizes a narrow natural one sentence instruction but excludes quotation/negation',()=>{
  expect(explicitSentenceLimit('你轻声给我一句回应就行')).toBe(1);
  expect(explicitSentenceLimit('不要给我一句回应就行')).toBeUndefined();
  expect(explicitSentenceLimit('“给我一句回应就行”是什么意思')).toBeUndefined();
 });
 it.each([['只想听你安慰两句',2],['请鼓励我三句',3],['给我两句开心的话就好',2]])('recognizes an explicit brief response count: %s',(user,count)=>{
  expect(explicitSentenceLimit(user)).toBe(count);
 });
 it.each(['我安慰两句','她安慰两句','不要安慰两句','“安慰两句”是什么意思'])('does not turn quoted, narrated or negated comfort into a limit: %s',user=>{
  expect(explicitSentenceLimit(user)).toBeUndefined();
 });
 it('holds a derived duration claim for actual source review',async()=>{
  const emit=vi.fn(),edit=vi.fn(async()=> '两个时刻对应不同地点，不能推出讲解持续时长。');
  const b=selectiveReplyBuffer({user:'按这些时间顺序聊聊',signal:new AbortController().signal,emit,edit});
  b.push('你听了十五分钟讲解。');expect(emit).not.toHaveBeenCalled();await b.finish('你听了十五分钟讲解。');expect(edit).toHaveBeenCalledOnce();
 });
 it('checks a continuation when the user has explicitly completed the prior step',async()=>{
  const emit=vi.fn(),edit=vi.fn(async()=> '我陪用户歇一歇。');
  const b=selectiveReplyBuffer({user:'接着往下写',history:[{role:'user',content:'这个整理动作已经完成。'}],signal:new AbortController().signal,emit,edit});
  b.push('我拿来另一批继续整理。');expect(emit).not.toHaveBeenCalled();await b.finish('我拿来另一批继续整理。');expect(edit).toHaveBeenCalledOnce();
 });
 it.each([
  {role:'assistant',content:'这个动作已经完成。'},
  {role:'user',content:'[语音识别待核，不能视为已确认原话]\n这个动作已经完成。'},
 ])('does not promote an untrusted history statement into a completion constraint',async history=>{
  const edit=vi.fn(),b=selectiveReplyBuffer({user:'接着往下写',history:[history],signal:new AbortController().signal,edit});
  b.push('我陪你聊聊。');await b.finish('我陪你聊聊。');expect(edit).not.toHaveBeenCalled();
 });
});
