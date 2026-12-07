import { describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { ConversationStore } from '../server/store.js';
import { buildAsrInitialFrame, mergeAsrTranscript } from '../server/ark-speech.js';
import { buildSessionAsrHints, mergeRecognitionVocabulary, readRecognitionVocabulary, RECOGNITION_VOCABULARY_KEY } from '../server/asr-context.js';

const term = { word: '小墨', sourceId: 'human-answer:test', confirmation: '用户确认：小墨正确' };
describe('confirmed ASR hints', () => {
  it('requires provenance, preserves prior terms, and avoids writes for identical retry', () => {
    const store = new ConversationStore(':memory:');
    try {
      const write = vi.spyOn(store, 'setState');
      expect(() => mergeRecognitionVocabulary(store, {terms:[{word:'小墨'}]})).toThrow();
      expect(() => mergeRecognitionVocabulary(store, {terms:[{...term, word:'bad\nword'}]})).toThrow();
      expect(() => mergeRecognitionVocabulary(store, {terms:[term], guesses:[]})).toThrow();
      mergeRecognitionVocabulary(store, {terms:[term]});
      const revision = store.memoryBackupRevision();
      const saved = store.getState(RECOGNITION_VOCABULARY_KEY);
      mergeRecognitionVocabulary(store, {terms:[term]});
      expect(write).toHaveBeenCalledTimes(1);
      expect(store.getState(RECOGNITION_VOCABULARY_KEY)).toBe(saved);
      expect(store.memoryBackupRevision()).toBe(revision);
      mergeRecognitionVocabulary(store, {terms:[{...term, word:'灵界'}]});
      expect(readRecognitionVocabulary(store).map(t=>t.word)).toEqual(['小墨','灵界']);
      expect(BigInt(store.memoryBackupRevision())).toBeGreaterThan(BigInt(revision));
      expect(readRecognitionVocabulary(store)[0]).toMatchObject({...term,timestamp:expect.any(String)});
    } finally { store.close(); }
  });
  it('enforces Unicode lengths, record cap and newest-to-oldest speaker mapping', () => {
    const store = new ConversationStore(':memory:');
    try {
      expect(()=>mergeRecognitionVocabulary(store,{terms:[{...term,word:'𠮷'.repeat(25)}]})).toThrow();
      expect(()=>mergeRecognitionVocabulary(store,{terms:Array.from({length:33},(_,i)=>({...term,word:`词语${i}`}))})).toThrow();
      mergeRecognitionVocabulary(store,{terms:Array.from({length:32},(_,i)=>({...term,word:`词语${i}`}))});
      const raw=store.getState(RECOGNITION_VOCABULARY_KEY);
      expect(mergeRecognitionVocabulary(store,{terms:[{...term,word:'新词'}]})).toHaveLength(33);
      expect(readRecognitionVocabulary(store).slice(0,32)).toEqual(JSON.parse(raw!).terms);
      store.appendTurn('current','user','first'); store.appendTurn('current','assistant','second');
      expect(buildSessionAsrHints(store,'current').contextData).toEqual([{speaker:'bot',text:'second'},{speaker:'user',text:'first'}]);
    } finally {store.close();}
  });
  it('preserves multiline human confirmation provenance verbatim', () => {
    const store=new ConversationStore(':memory:');
    try {
      const confirmation='问题：哪个拼写正确？\n回答：左边正确。';
      mergeRecognitionVocabulary(store,{terms:[{...term,confirmation}]});
      expect(readRecognitionVocabulary(store)[0].confirmation).toBe(confirmation);
    } finally {store.close();}
  });
  it('rejects corruption without overwriting state or breaking live recognition', () => {
    const store = new ConversationStore(':memory:');
    try {
      store.setState(RECOGNITION_VOCABULARY_KEY, '{broken');
      expect(()=>readRecognitionVocabulary(store)).toThrow(/词表/);
      expect(()=>mergeRecognitionVocabulary(store,{terms:[term]})).toThrow(/词表/);
      expect(buildSessionAsrHints(store,'current')).toEqual({});
      expect(store.getState(RECOGNITION_VOCABULARY_KEY)).toBe('{broken');
    } finally { store.close(); }
  });
  it('includes only bounded newest-first current-session turns and confirmed words', () => {
    const store = new ConversationStore(':memory:');
    try {
      mergeRecognitionVocabulary(store,{terms:[term]});
      store.appendTurn('other','user','PRIVATE OTHER SESSION');
      store.setState('sumoer.owner-prompt.v1','PRIVATE OWNER');
      store.appendTurn('current','user','old');
      store.appendTurn('current','assistant','model guess');
      store.appendTurn('current','user','𠮷'.repeat(300));
      const hints = buildSessionAsrHints(store,'current');
      expect(hints.hotwords).toContain('小墨');
      expect(hints.contextData?.[0]).toEqual({speaker:'user',text:'𠮷'.repeat(240)});
      expect(JSON.stringify(hints)).not.toContain('PRIVATE');
      expect(hints.contextData).toHaveLength(1);
    } finally { store.close(); }
  });
  it('serializes official corpus JSON and restricts bidirectional endpoints to short hotwords', () => {
    const hints = {hotwords:['小墨','灵界'],contextData:[{speaker:'bot' as const,text:'recent'}]};
    const decode = (frame:Buffer)=>JSON.parse(gunzipSync(frame.subarray(12)).toString()).request;
    expect(decode(buildAsrInitialFrame()).corpus).toBeUndefined();
    const request=decode(buildAsrInitialFrame(1,hints));
    expect(request.enable_nonstream).toBe(false);
    expect(JSON.parse(request.corpus.context)).toEqual({hotwords:[{word:'小墨'},{word:'灵界'}],context_type:'dialog_ctx',context_data:hints.contextData});
    const stream=JSON.parse(decode(buildAsrInitialFrame(1,{hotwords:['𠮷'.repeat(24),'河'.repeat(24)],contextData:hints.contextData},'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel')).corpus.context);
    expect(stream.context_data).toBeUndefined();
    expect(stream.hotwords).toEqual([{word:'𠮷'.repeat(24)}]);
    expect(mergeAsrTranscript('', '小莫在冥界')).toBe('小莫在冥界');
  });
});
