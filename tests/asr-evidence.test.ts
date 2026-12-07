import {expect,it,vi} from 'vitest';
import {gunzipSync} from 'node:zlib';
import {captureVoiceRecognition,reviewVoiceRecognition,persistRecognitionEvidence,readRecognitionEvidence} from '../server/asr-evidence.js';

const pcm=Buffer.from([1,2,3,4]);
const run=(rawText:string,spans:Array<{text:string;kind:'name'|'number'|'negation'}>=[],secondText=rawText,hints={})=>reviewVoiceRecognition({rawText,pcm,sessionId:'s',hints,analyze:async()=>JSON.stringify({spans}),recognize:async()=>secondText});
it('holds unseen names even when two recognitions agree and sends unbiased second hints',async()=>{
 const recognize=vi.fn(async()=> '我在星海城工作');
 const review=await reviewVoiceRecognition({rawText:'我在星海城工作',pcm,sessionId:'s',hints:{hotwords:['另一个地方']},analyze:async()=>JSON.stringify({spans:[{text:'星海城',kind:'name'}]}),recognize});
 expect(review.status).toBe('pending');expect(recognize).toHaveBeenCalledExactlyOnceWith({},expect.any(AbortSignal));
});
it('holds disagreements and never replaces a legal homophone with a hinted spelling',async()=>{
 const review=await run('河谷很好',[{text:'河谷',kind:'name'}],'荷谷很好',{hotwords:['荷谷']});
 expect(review).toMatchObject({status:'pending',rawText:'河谷很好',secondText:'荷谷很好'});
});
it('clears only exactly hinted names with independent agreement',async()=>{
 expect((await run('去青原城',[{text:'青原城',kind:'name'}],'去青原城',{hotwords:['青原城'],confirmedWords:['青原城']})).status).toBe('clear');
});
it('never treats ephemeral ASR bias as human confirmation',async()=>{
 expect((await run('去青原城',[{text:'青原城',kind:'name'}],'去青原城',{hotwords:['青原城']})).status).toBe('pending');
});
it('clears nonsensitive speech without a second pass',async()=>{
 const recognize=vi.fn(async()=> '');
 expect((await reviewVoiceRecognition({rawText:'今天感觉很好',pcm,sessionId:'s',hints:{},analyze:async()=>'{"spans":[]}',recognize})).status).toBe('clear');expect(recognize).not.toHaveBeenCalled();
});
it('requires agreement for numbers and negation, ignoring only punctuation and spaces',async()=>{
 expect((await run('我不去，三点回来',[],'我不去 三点回来。')).status).toBe('clear');
 expect((await run('三点回来',[],'3点回来')).status).toBe('pending');
 expect((await run('我不去',[],'我去')).status).toBe('pending');
});
it('detects introduced names and quoted titles without model detection',async()=>{
 expect((await run('这个项目叫星潮计划')).status).toBe('pending');
 expect((await run('我正在读《远山来信》')).spans).toContainEqual({text:'远山来信',kind:'name'});
});
it('fails closed on analyzer failure or invalid substring and secondary failure',async()=>{
 const review=await reviewVoiceRecognition({rawText:'今天很好',pcm,sessionId:'s',hints:{},analyze:async()=>'{"spans":[{"text":"不存在","kind":"name"}]}',recognize:async()=>{throw new Error('unavailable');}});
 expect(review.status).toBe('pending');expect(review.reasons.length).toBeGreaterThan(0);
});
it('propagates user abort without recognition or analyzing',async()=>{
 const controller=new AbortController();controller.abort();const analyze=vi.fn(),recognize=vi.fn();
 await expect(reviewVoiceRecognition({rawText:'文本',pcm,sessionId:'s',hints:{},signal:controller.signal,analyze,recognize})).rejects.toMatchObject({name:'AbortError'});expect(analyze).not.toHaveBeenCalled();expect(recognize).not.toHaveBeenCalled();
});
it('roundtrips source PCM and refuses evidence overwrite, identity mismatch and corruption',async()=>{
 const review=await run('今天感觉很好');expect(gunzipSync(Buffer.from(review.audioGzipBase64,'base64'))).toEqual(pcm);
 const state=new Map<string,string>();const store={getState:(k:string)=>state.get(k),setState:(k:string,v:string)=>{state.set(k,v);}};const turn={id:3,sessionId:'s',content:review.rawText};
 persistRecognitionEvidence(store,turn,review);persistRecognitionEvidence(store,turn,review);expect(readRecognitionEvidence(store,turn)).toEqual(review);
 expect(()=>persistRecognitionEvidence(store,turn,{...review,status:'pending'})).toThrow();expect(()=>readRecognitionEvidence(store,{...turn,content:'改写'})).toThrow();
 state.set('memory.asr-evidence.v1.3','{}');expect(()=>readRecognitionEvidence(store,turn)).toThrow();
});

it('captures single-pass provenance synchronously without claiming independent review',()=>{
 const review=captureVoiceRecognition({rawText:'我的朋友叫岑砚舟，不是三点。',pcm,sessionId:'s'});
 expect(review).toMatchObject({mode:'single-pass',status:'clear',spans:[],reasons:[]});
 expect(review.secondText).toBeUndefined();
 expect(gunzipSync(Buffer.from(review.audioGzipBase64,'base64'))).toEqual(pcm);
 const state=new Map<string,string>();const store={getState:(k:string)=>state.get(k),setState:(k:string,v:string)=>{state.set(k,v);}};
 const turn={id:4,sessionId:'s',content:review.rawText};persistRecognitionEvidence(store,turn,review);
 expect(readRecognitionEvidence(store,turn)).toEqual(review);
 expect(()=>persistRecognitionEvidence(store,{...turn,id:5},{...review,secondText:review.rawText})).toThrow(/单次识别/);
});
it('reads pre-mode historical pending evidence without rewriting or clearing it',async()=>{
 const {mode,...legacy}=await run('我在青原城工作',[{text:'青原城',kind:'name'}]);
 const state=new Map<string,string>();const store={getState:(k:string)=>state.get(k),setState:(k:string,v:string)=>{state.set(k,v);}};
 const turn={id:6,sessionId:'s',content:legacy.rawText};persistRecognitionEvidence(store,turn,legacy);
 const before=state.get('memory.asr-evidence.v1.6');
 expect(readRecognitionEvidence(store,turn)).toMatchObject({mode:'legacy-reviewed',status:'pending'});
 expect(state.get('memory.asr-evidence.v1.6')).toBe(before);
 expect(()=>persistRecognitionEvidence(store,turn,captureVoiceRecognition({rawText:legacy.rawText,pcm,sessionId:'s'}))).toThrow(/覆盖/);
});
