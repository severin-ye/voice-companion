import {expect,it} from 'vitest';
import {buildSessionAsrHints} from '../server/asr-context.js';
import type {StoredTurn} from '../server/store.js';
const hints=(turns:Partial<StoredTurn>[])=>buildSessionAsrHints({getState:()=>undefined,listSessionTurns:()=>turns as StoredTurn[]},'s');
it('uses spoken assistant segments so voice directions do not displace heard topic',()=>{
 const value=hints([{sessionId:'s',role:'user',content:'石人大运河是什么？'},{sessionId:'s',role:'assistant',content:'（'+ '柔声'.repeat(180)+'）石人大运河是一段故事。',segments:[{kind:'voice',text:'柔声'.repeat(180)},{kind:'speech',text:'石人大运河是一段故事。'}]}]);
 expect(value.contextData).toEqual([{speaker:'bot',text:'石人大运河是一段故事。'},{speaker:'user',text:'石人大运河是什么？'}]);
});
it('supplies only played prefix and omits a reply cancelled before playback',()=>{
 const value=hints([{sessionId:'s',role:'user',content:'讲灵界。'},{sessionId:'s',role:'assistant',content:'已经播放。还没有播放的冥界话题。',playback:{interrupted:true,incomplete:true,spokenPrefix:'已经播放。'}},{sessionId:'s',role:'assistant',content:'完全未播的另一段。',playback:{interrupted:true,incomplete:true,spokenPrefix:''}}]);
 expect(value.contextData).toEqual([{speaker:'bot',text:'已经播放。'},{speaker:'user',text:'讲灵界。'}]);
});
