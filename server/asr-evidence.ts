import { promptText } from "../shared/prompt-runtime.js";
import {createHash,randomUUID} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {z} from 'zod';
import type {AsrHints} from './asr-context.js';
import type {ConversationStore} from './store.js';

const Span=z.object({text:z.string().min(1),kind:z.enum(['name','number','negation'])}).strict();
const Review=z.object({
 id:z.string().min(1),sessionId:z.string().min(1),rawText:z.string(),spans:z.array(Span),
 mode:z.enum(['single-pass','legacy-reviewed']).optional(),
 status:z.enum(['clear','pending']),secondText:z.string().optional(),audioSha256:z.string().regex(/^[a-f0-9]{64}$/),
 audioGzipBase64:z.string().min(1),reasons:z.array(z.string()),createdAt:z.iso.datetime(),
}).strict();
export type VoiceRecognitionReview=z.infer<typeof Review>;
type EvidenceStore=Pick<ConversationStore,'getState'|'setState'>;
type SourceTurn={id:number|string;sessionId:string;content:string};
const normalize=(text:string)=>text.replace(/[\p{P}\s]/gu,'');


function fallbackSpans(raw:string):VoiceRecognitionReview['spans'] {
 const spans:VoiceRecognitionReview['spans']=[];
 const collect=(pattern:RegExp,kind:'name'|'number'|'negation',group=0)=>{
  for(const match of raw.matchAll(pattern)){const text=match[group];if(text)spans.push({text,kind});}
 };
 collect(/[《〈「『“"]([^》〉」』”"\r\n]{2,60})[》〉」』”"]/gu,'name',1);
 collect(/(?:名字(?:是|叫)|名叫|叫做|称为|昵称(?:是|叫)|项目叫|改名为|以后叫|我叫)([^，。！？!?；;\r\n]{2,24})/gu,'name',1);
 collect(/(?:\d+(?:[.,]\d+)*|[零〇一二两三四五六七八九十百千万亿]+)(?:点|分|秒|年|月|日|岁|个|次|米|元|%|％)?/gu,'number');
 collect(/不(?:再|是|要|会|能|去|想|可|用|对)?|没(?:有|去|做|听|说|能)?|未(?:曾|完成)?|别|无(?:法|需)?|取消|否认/gu,'negation');
 return spans;
}

/** Capture provenance only. Clear means eligible under the selected single-pass policy,
 * never that the transcript was verified by a model or independent recognizer. */
export function captureVoiceRecognition(input:{rawText:string;pcm:Buffer;sessionId:string;signal?:AbortSignal}):VoiceRecognitionReview {
 input.signal?.throwIfAborted();
 return {id:randomUUID(),sessionId:input.sessionId,rawText:input.rawText,mode:'single-pass',status:'clear',spans:[],reasons:[],
  audioSha256:createHash('sha256').update(input.pcm).digest('hex'),audioGzipBase64:gzipSync(input.pcm).toString('base64'),createdAt:new Date().toISOString()};
}

/** A deadline also settles callbacks that ignore cancellation; user cancellation is never downgraded. */
async function bounded<T>(operation:(signal:AbortSignal)=>Promise<T>,milliseconds:number,parent?:AbortSignal):Promise<T> {
 parent?.throwIfAborted();
 const controller=new AbortController();
 const signal=parent?AbortSignal.any([parent,controller.signal]):controller.signal;
 let timer:ReturnType<typeof setTimeout>|undefined;
 let abort!:()=>void;
 try {
  return await Promise.race([Promise.resolve().then(()=>{signal.throwIfAborted();return operation(signal);}),new Promise<never>((_resolve,reject)=>{
   abort=()=>reject(signal.reason || new DOMException('已取消','AbortError'));
   signal.addEventListener('abort',abort,{once:true});
   timer=setTimeout(()=>controller.abort(new DOMException('识别复核超时','TimeoutError')),milliseconds);
  })]);
 } finally {if(timer)clearTimeout(timer);signal.removeEventListener('abort',abort);}
}

/** Archived backup only; the active voice pipeline uses captureVoiceRecognition. */
export async function reviewVoiceRecognition(input:{
 rawText:string;pcm:Buffer;sessionId:string;hints:AsrHints;signal?:AbortSignal;deadlineAt?:number;
 analyze:(system:string,user:string,signal?:AbortSignal)=>Promise<string>;
 recognize:(hints:AsrHints,signal?:AbortSignal)=>Promise<string>;
}):Promise<VoiceRecognitionReview> {
 input.signal?.throwIfAborted();
 const review:VoiceRecognitionReview={id:randomUUID(),sessionId:input.sessionId,rawText:input.rawText,mode:'legacy-reviewed',spans:fallbackSpans(input.rawText),status:'clear',
  audioSha256:createHash('sha256').update(input.pcm).digest('hex'),audioGzipBase64:gzipSync(input.pcm).toString('base64'),reasons:[],createdAt:new Date().toISOString()};
 const budget=(limit:number)=>Math.max(1,Math.min(limit,(input.deadlineAt??Infinity)-Date.now()-150));
 let analysisFailed=false;
 try {
  const text=await bounded(signal=>input.analyze(promptText("asr.risk"),JSON.stringify({rawText:input.rawText}),signal),budget(3500),input.signal);
  const parsed=z.object({spans:z.array(Span).max(200)}).strict().parse(JSON.parse(text));
  if(parsed.spans.some(span=>!input.rawText.includes(span.text)))throw new Error('invalid span');
  review.spans.push(...parsed.spans);
 } catch {
  input.signal?.throwIfAborted();analysisFailed=true;review.reasons.push('risk_analysis_unavailable');
 }
 review.spans=[...new Map(review.spans.map(span=>[JSON.stringify(span),span])).values()];
 if(!analysisFailed&&!review.spans.length)return review;
 if(review.spans.some(span=>span.kind==='name'&&!input.hints.confirmedWords?.includes(span.text)))review.reasons.push('unconfirmed_name');
 try {
  review.secondText=await bounded(signal=>input.recognize({},signal),budget(4500),input.signal);
  if(!review.secondText.trim()||normalize(review.secondText)!==normalize(input.rawText))review.reasons.push('recognition_disagreement');
 } catch {
  input.signal?.throwIfAborted();review.reasons.push('second_recognition_unavailable');
 }
 input.signal?.throwIfAborted();
 review.status=review.reasons.length?'pending':'clear';
 return review;
}

export function recognitionEvidenceKey(turnId:number|string):string {
 if(typeof turnId==='number'&&(!Number.isSafeInteger(turnId)||turnId<0)||typeof turnId==='string'&&(!turnId.trim()||turnId.length>200||/[\p{Cc}\p{Cf}]/u.test(turnId)))throw new Error('语音证据消息标识无效');
 return 'memory.asr-evidence.v1.'+encodeURIComponent(String(turnId));
}

const Envelope=z.object({turnId:z.union([z.number().int().nonnegative(),z.string().min(1)]),sessionId:z.string().min(1),rawText:z.string(),review:Review}).strict();
function validateSource(review:VoiceRecognitionReview,turn:{sessionId?:string;content:string}):void {
 if(review.sessionId!==turn.sessionId||review.rawText!==turn.content||review.spans.some(span=>!review.rawText.includes(span.text)))throw new Error('语音证据与原始消息不匹配');
 let audio:Buffer;
 try {audio=gunzipSync(Buffer.from(review.audioGzipBase64,'base64'));}catch{throw new Error('语音证据音频损坏');}
 if(createHash('sha256').update(audio).digest('hex')!==review.audioSha256)throw new Error('语音证据音频校验失败');
 if(review.mode==='single-pass'&&(review.status!=='clear'||review.secondText!==undefined||review.spans.length||review.reasons.length))throw new Error('单次识别证据不能冒充复核结果');
 if(review.status==='clear'&&review.reasons.length)throw new Error('语音证据审查状态冲突');
}

/** Original evidence is insert-only. Future confirmations must be stored separately. */
export function persistRecognitionEvidence(store:EvidenceStore,turn:SourceTurn,review:VoiceRecognitionReview):void {
 const parsed=Review.parse(review);validateSource(parsed,turn);
 const key=recognitionEvidenceKey(turn.id);
 const value=JSON.stringify(Envelope.parse({turnId:turn.id,sessionId:turn.sessionId,rawText:turn.content,review:parsed}));
 const existing=store.getState(key);
 if(existing!==undefined){readRecognitionEvidence(store,turn);if(existing!==value)throw new Error('禁止覆盖原始语音证据');return;}
 store.setState(key,value);
}

export function readRecognitionEvidence(store:Pick<EvidenceStore,'getState'>,turn:{id?:number|string;sessionId?:string;content:string}):VoiceRecognitionReview|undefined {
 if(turn.id===undefined)return undefined;
 const value=store.getState(recognitionEvidenceKey(turn.id));if(value===undefined)return undefined;
 const saved=Envelope.parse(JSON.parse(value));
 if(saved.turnId!==turn.id||saved.sessionId!==turn.sessionId||saved.rawText!==turn.content)throw new Error('语音证据来源标识不匹配');
 validateSource(saved.review,turn);return {...saved.review,mode:saved.review.mode??'legacy-reviewed'};
}
