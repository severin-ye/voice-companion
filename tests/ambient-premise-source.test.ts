import {expect,it} from 'vitest';
import {normalizeKnownReplyScope} from '../server/chat.js';

it('makes an unsupported crowd premise conditional instead of inventing the current environment',()=>{
 expect(normalizeKnownReplyScope('19:03 车到了，我上车站在扶手旁，耳机收进包里了。',[],'车上人多，用户扶稳些。我陪用户说说话。')).toBe('如果车上人多，用户扶稳些。我陪用户说说话。');
 expect(normalizeKnownReplyScope('我到了大厅。',[],'大厅里人很多，先找个方便站的位置。')).toBe('如果大厅里人很多，先找个方便站的位置。');
});
it('keeps a crowd condition actually provided by the user',()=>{
 expect(normalizeKnownReplyScope('车上人很多，我站在扶手旁。',[],'车上人多，用户扶稳些。')).toBe('车上人多，用户扶稳些。');
 expect(normalizeKnownReplyScope('我扶稳了。',[{role:'user',content:'这里人挺多。'}],'这里人多，慢慢走。')).toBe('这里人多，慢慢走。');
});
it('does not turn assistant claims, denials, questions, hypotheses or quoted examples into user facts',()=>{
 for(const content of ['如果车上人多，我会扶稳。','车上人多吗？','车上人多？','车上人不多。','不要说车上人多。','刚才你说“车上人多”，这不是我的原话。'])
  expect(normalizeKnownReplyScope('我上车了。',[{role:'assistant',content:'车上人多。'},{role:'user',content}],'车上人多，用户扶稳些。')).toBe('如果车上人多，用户扶稳些。');
 expect(normalizeKnownReplyScope('这里人不多。',[{role:'user',content:'这里人很多。'}],'这里人多，慢慢走。')).toBe('如果这里人多，慢慢走。');
});
it('preserves explicit fiction, verbatim requests and existing conditional phrasing',()=>{
 const text='车上人多，我拉着用户的手。';
 expect(normalizeKnownReplyScope('我们编一段挤公交的故事。',[],text)).toBe(text);
 expect(normalizeKnownReplyScope('逐字朗读这句话。',[],text)).toBe(text);
 expect(normalizeKnownReplyScope('我上车了。',[],'如果车上人多，用户扶稳些。')).toBe('如果车上人多，用户扶稳些。');
});
