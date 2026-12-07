import {expect,it} from 'vitest';
import {buildSessionAsrHints,mergeRecognitionVocabulary,readRecognitionVocabulary,serializeAsrContext,bindExplicitAsrCorrection} from '../server/asr-context.js';
import type {StoredTurn} from '../server/store.js';
function fixture(turns:Partial<StoredTurn>[]=[]){const state=new Map<string,string>();return {getState:(k:string)=>state.get(k),setState:(k:string,v:string)=>{state.set(k,v);},listSessionTurns:()=>turns as StoredTurn[]};}
it('derives transient topic words from eligible current-session user sources only',()=>{
 const store=fixture([{id:1,sessionId:'s',role:'user',content:'项目叫星潮计划。还有 DeltaKit 和《远山来信》。'},{id:2,sessionId:'other',role:'user',content:'项目叫外部秘密。'},{id:3,sessionId:'s',role:'user',content:'项目叫不可靠词。',recognition:{id:'r',status:'pending'}},{id:4,sessionId:'s',role:'assistant',content:'项目叫助手猜测。'}]);
 const hints=buildSessionAsrHints(store,'s');expect(hints.hotwords).toEqual(expect.arrayContaining(['星潮计划','DeltaKit','远山来信']));
 expect(hints.hotwords).not.toContain('外部秘密');expect(hints.hotwords).not.toContain('不可靠词');expect(hints.hotwords).not.toContain('助手猜测');expect(hints.confirmedWords||[]).toEqual([]);expect(readRecognitionVocabulary(store)).toEqual([]);
 expect(hints.topicSources).toContainEqual({word:'星潮计划',turnId:1,sessionId:'s'});
});
it('prioritizes currently heard confirmed topic words before old unrelated terms inside provider budget',()=>{
 const store=fixture([{id:1,sessionId:'s',role:'assistant',content:'继续讲青原城。'}]);
 mergeRecognitionVocabulary(store,{terms:[...Array.from({length:15},(_,i)=>({word:`无关旧名${i}`,sourceId:`user:${i}`,confirmation:'用户确认该词'})),{word:'青原城',sourceId:'user:new',confirmation:'用户确认青原城'}]});
 const hints=buildSessionAsrHints(store,'s');expect(hints.hotwords?.[0]).toBe('青原城');expect(hints.hotwords!.join('').length).toBeLessThanOrEqual(40);expect(hints.confirmedWords).toContain('青原城');
 const serialized=JSON.parse(serializeAsrContext(hints)!);expect(serialized.confirmedWords).toBeUndefined();expect(serialized.topicSources).toBeUndefined();
});
it('retains the 33rd confirmed record without deleting older sources and keeps per-request cap',()=>{
 const store=fixture();const term=(i:number)=>({word:`词语${i}`,sourceId:`user:${i}`,confirmation:'真实用户确认'});
 mergeRecognitionVocabulary(store,{terms:Array.from({length:32},(_,i)=>term(i))});mergeRecognitionVocabulary(store,{terms:[term(32)]});
 expect(readRecognitionVocabulary(store)).toHaveLength(33);expect(readRecognitionVocabulary(store)[0].sourceId).toBe('user:0');expect(()=>mergeRecognitionVocabulary(store,{terms:Array.from({length:33},(_,i)=>term(i))})).toThrow();
});

it('keeps explicit current-session corrections transient and ahead of unrelated saved terms',()=>{
 const turns:Partial<StoredTurn>[]=[{id:1,sessionId:'s',role:'user',content:'项目叫旧项目。'},
  {id:2,sessionId:'s',role:'user',content:'我说的是鹭溪镇，不是鹿溪镇。'},
  {id:3,sessionId:'s',role:'assistant',content:'知道了。'}];
 const store=fixture(turns);
 mergeRecognitionVocabulary(store,{terms:Array.from({length:15},(_,i)=>({word:`旧确认词${i}`,sourceId:`user:${i}`,confirmation:'真实用户确认'}))});
 const before=readRecognitionVocabulary(store);
 const hints=buildSessionAsrHints(store,'s');
 expect(hints.hotwords?.[0]).toBe('鹭溪镇');
 expect(hints.topicSources).toContainEqual({word:'鹭溪镇',turnId:2,sessionId:'s'});
 expect(hints.confirmedWords).not.toContain('鹭溪镇');
 expect(readRecognitionVocabulary(store)).toEqual(before);
 expect(turns[1].content).toBe('我说的是鹭溪镇，不是鹿溪镇。');
});
it('keeps the latest user words audible in ASR context when the following bot reply fills the budget',()=>{
 const store=fixture([{id:0,sessionId:'s',role:'user',content:'请解释鹿溪镇。'},{id:1,sessionId:'s',role:'user',content:'我说鹭溪镇。'},
  {id:2,sessionId:'s',role:'assistant',content:'关于鹿溪镇的旧解释。'.repeat(40)}]);
 const hints=buildSessionAsrHints(store,'s');
 expect(hints.contextData).toContainEqual({speaker:'user',text:'我说鹭溪镇。'});
 expect(hints.contextData!.reduce((n,t)=>n+Array.from(t.text).length,0)).toBeLessThanOrEqual(240);
 expect(hints.hotwords?.[0]).toBe('鹭溪镇');
});
it.each(['不是鹿溪镇，是鹭溪镇。','我说的不是鹿溪镇，是鹭溪镇。','我说的是鹭溪镇。','我说鹭溪镇。'])('uses a standalone explicit correction as a request hint: %s',content=>{
 const hints=buildSessionAsrHints(fixture([{id:0,sessionId:'s',role:'user',content:'请解释鹿溪镇。'},{id:1,sessionId:'s',role:'user',content}]),'s');
 expect(hints.hotwords).toContain('鹭溪镇');
 expect(hints.confirmedWords).toBeUndefined();
});
it.each(['我说的是鹭溪镇吗？','我说的是鹭溪镇吗','我说的不是鹭溪镇。','他说我说鹭溪镇。','“我说鹭溪镇。”','演一个角色说我说鹭溪镇。','我说不是鹭溪镇。'])('does not treat questions, negation, or quoted dialogue as a correction: %s',content=>{
 const hints=buildSessionAsrHints(fixture([{id:1,sessionId:'s',role:'user',content}]),'s');
 expect(hints.topicSources?.some(source=>source.word==='鹭溪镇')).not.toBe(true);
 if(!/[“”]/u.test(content))expect(hints.hotwords).toEqual([]);
 expect(hints.confirmedWords).toBeUndefined();
});
it('does not reuse an earlier correction after the user changes topic or from pending or other-session text',()=>{
 const store=fixture([{id:0,sessionId:'s',role:'user',content:'请解释鹿溪镇。'},{id:1,sessionId:'s',role:'user',content:'我说鹭溪镇。'},
  {id:2,sessionId:'s',role:'user',content:'换个话题吧。'},
  {id:3,sessionId:'other',role:'user',content:'我说鹭溪镇。'},
  {id:4,sessionId:'s',role:'user',content:'我说鹭溪镇。',recognition:{id:'r',status:'pending'}}]);
 expect(buildSessionAsrHints(store,'s').hotwords).not.toContain('鹭溪镇');
});

it.each(['我说鹭。','我说'+ '鹭'.repeat(25)+'。','我说鹭\u0000溪镇。'])('does not truncate an oversized or invalid correction into a new hint',content=>{
 const store=fixture([{id:1,sessionId:'s',role:'user',content}]);
 expect(buildSessionAsrHints(store,'s').hotwords).toEqual([]);
 expect(readRecognitionVocabulary(store)).toEqual([]);
});

it('binds a short correction to the adjacent actual user source rather than an assistant guess',()=>{
 const current={id:4,content:'我说鹭溪镇。'};
 const history=[{id:1,role:'user',content:'讲松湾镇的历史。'},
  {id:2,role:'user',content:'鹿溪镇在哪里？'},
  {id:3,role:'assistant',content:'你说的是松湾镇还是别的地方？'}];
 expect(bindExplicitAsrCorrection(current,history)).toEqual({word:'鹭溪镇',correction:current,original:{id:2,content:'鹿溪镇在哪里？'}});
 expect(bindExplicitAsrCorrection(current,[...history,{...current,role:'user'},{id:5,role:'assistant',content:'后来的句子。'}])).toEqual({word:'鹭溪镇',correction:current,original:{id:2,content:'鹿溪镇在哪里？'}});
 expect(history[1].content).toBe('鹿溪镇在哪里？');
});
it('does not invent a corrected original when only assistant guesses or another session are available',()=>{
 expect(bindExplicitAsrCorrection({content:'我说鹭溪镇。'},[{role:'assistant',content:'是鹿溪镇吗？'}])).toBeUndefined();
 expect(bindExplicitAsrCorrection({content:'我说鹭溪镇。',sessionId:'s'},[{role:'user',content:'鹿溪镇？',sessionId:'other'}])).toBeUndefined();
});
