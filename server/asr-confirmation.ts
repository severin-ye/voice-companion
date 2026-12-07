import { defaultPromptText, promptText } from "../shared/prompt-runtime.js";
import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {ConversationStore} from './store.js';
import {mergeRecognitionVocabulary} from './asr-context.js';
import {readRecognitionEvidence} from './asr-evidence.js';

const Answer=z.object({answersQuestion:z.boolean(),terms:z.array(z.string().min(2).max(24)).max(12)}).strict();
const SYSTEM=defaultPromptText("asr.confirmation");
const explicit=/(?:正确|应当|应该|应写|写作|写成|名字|名称|名叫|叫做|叫|不是.{1,24}[，,]?是|的[\p{Script=Han}](?:[，,。；;]|$))/u;
const key=(id:number)=>'memory.asr-confirmations.v1.'+id;

/** Learning uses actual, adjacent user/assistant sources, never model-generated spelling. */
export async function learnAsrConfirmation(store:ConversationStore,input:{sessionId:string;responseId:string;userText:string},analyze:(system:string,user:string)=>Promise<string>):Promise<string|undefined>{
 if(typeof store.listSessionTurns!=='function')return;
 const turns=store.listSessionTurns(input.sessionId);
 const answer=turns.find(t=>t.role==='user'&&t.operationId===input.responseId);
 if(!answer||answer.content!==input.userText||!explicit.test(answer.content))return;
 const answerIndex=turns.findIndex(t=>t.id===answer.id);
 const questionTurn=turns.slice(0,answerIndex).reverse().find(t=>t.role==='assistant');
 if(!questionTurn)return;
 const target=turns.slice(0,answerIndex).reverse().find(t=>{
  if(t.role!=='user'||!t.operationId)return false;
  try {const q=JSON.parse(store.getState('mem0.asr-clarification.v1.'+t.operationId)||'null');return q?.status==='pending'&&q.turnId===t.id&&q.sessionId===input.sessionId&&q.rawText===t.content&&questionTurn.content.includes(q.question);}catch{return false;}
 });
 if(!target)return;
 const raw=store.getState(key(target.id));
 const history=raw?JSON.parse(raw):[];
 if(!Array.isArray(history))throw Error('字形确认历史损坏，原件保留');
 if(history.some(h=>h.answerTurnId===answer.id))return promptText("asr.confirmation-repeated");
 let result:z.infer<typeof Answer>;
 try {result=Answer.parse(JSON.parse(await analyze(promptText("asr.confirmation"),JSON.stringify({question:questionTurn.content,original:target.content,answer:answer.content}))));}catch{return;}
 if(!result.answersQuestion||!result.terms.length||result.terms.some(w=>!answer.content.includes(w)||/[\p{Cc}\p{Cf}]/u.test(w)))return;
 const review=readRecognitionEvidence(store,answer);
 if(review){
  // A spoken homophone cannot establish its own spelling. Each character must
  // have an explicit orthographic explanation AND the independent pass agree.
  if(review.reasons.some(r=>r!=='unconfirmed_name')||!review.secondText)return;
  const explained=result.terms.every(word=>[...word].every(char=>new RegExp('(?:[^，。！？；;]{1,16}的'+char+'(?:[，。！？；;]|$)|'+char+'是[^，。！？；;]{2,16})','u').test(answer.content)));
  if(!explained)return;
 }
 const staged=new Map<string,string>();
 const proxy={getState:(k:string)=>staged.get(k)??store.getState(k),setState:(k:string,v:string)=>{staged.set(k,v);}};
 mergeRecognitionVocabulary(proxy,{terms:[...new Set(result.terms)].map(word=>({word,sourceId:'turn:'+answer.id,confirmation:answer.content}))});
 const entry={targetTurnId:target.id,targetRecognitionId:readRecognitionEvidence(store,target)?.id,questionTurnId:questionTurn.id,questionOriginal:questionTurn.content,answerTurnId:answer.id,answerOriginal:answer.content,terms:result.terms,createdAt:new Date().toISOString(),answerHash:createHash('sha256').update(answer.content).digest('hex')};
 staged.set(key(target.id),JSON.stringify([...history,entry]));
 const pendingKey='mem0.asr-clarification.v1.'+target.operationId;
 const pending=JSON.parse(store.getState(pendingKey)!);
 staged.set(pendingKey,JSON.stringify({...pending,status:'answered',answerTurnId:answer.id}));
 store.setStatesAtomic([...staged].map(([key,value])=>({key,value})));
 return promptText("asr.confirmation-context");
}
