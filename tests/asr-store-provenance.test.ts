import {describe,it,expect} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {ConversationStore} from '../server/store.js';
import {conversationHistory} from '../server/conversation-context.js';
import {captureVoiceRecognition,readRecognitionEvidence} from '../server/asr-evidence.js';
import {hydrateMemoryTurns,assertMemorySourcesEligible} from '../server/memory/asr-source-policy.js';
import {sourcesFor} from '../server/memory/evidence.js';

describe('voice originals and memory eligibility',()=>{
 it('saves raw text and pending evidence together, keeps identity through history, and excludes it from factual support',()=>{
  const dir=mkdtempSync(join(tmpdir(),'asr-source-'));
  const store=new ConversationStore(join(dir,'conversations.db'));
  try {
   const pcm=Buffer.from([0,1,2,3]);
   const review={id:'recognition-1',sessionId:'s',rawText:'我的朋友叫岑砚舟。',status:'pending' as const,spans:[{text:'岑砚舟',kind:'name' as const}],audioSha256:createHash('sha256').update(pcm).digest('hex'),audioGzipBase64:gzipSync(pcm).toString('base64'),reasons:['new name'],createdAt:new Date().toISOString()};
   expect(store.appendVoiceTurn('s',review.rawText,'op-1',review)).toBe(true);
   expect(store.appendVoiceTurn('s',review.rawText,'op-1',review)).toBe(false);
   const turn=store.listSessionTurns('s')[0];
   expect(turn.content).toBe(review.rawText);
   expect(turn.recognition?.status).toBe('pending');
   expect(conversationHistory([turn])[0]).toMatchObject({id:turn.id,sessionId:'s',recognition:{status:'pending'}});
   expect(sourcesFor([review.rawText],conversationHistory([turn]))).toEqual([]);
   store.appendTurn('typed','user',review.rawText);
   expect(sourcesFor([review.rawText],store.listSessionTurns('typed'))).toHaveLength(1);
   expect(()=>store.appendVoiceTurn('s','原文被换掉了','op-2',review)).toThrow();
   expect(store.listSessionTurns('s')).toHaveLength(1);
   expect(()=>store.appendVoiceTurn('s',review.rawText,'op-1',{...review,id:'different'})).toThrow();
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
 });
});

it('new single-pass voice remains eligible for source-faithful memory without rewriting old pending sources',()=>{
 const store=new ConversationStore(':memory:');
 try {
  const text='我的朋友叫岑砚舟。';const review=captureVoiceRecognition({rawText:text,pcm:Buffer.from([1,2,3,4]),sessionId:'s'});
  store.appendVoiceTurn('s',text,'single',review);
  const [turn]=hydrateMemoryTurns(store,store.listSessionTurns('s'));
  expect(readRecognitionEvidence(store,turn)?.mode).toBe('single-pass');
  expect(sourcesFor([text],[turn])).toHaveLength(1);
  expect(()=>assertMemorySourcesEligible(store,{evidence:[text],contextTurns:[turn]})).not.toThrow();
  store.appendVoiceTurn('s',text,'old',{...review,id:'old',mode:'legacy-reviewed',status:'pending',reasons:['unconfirmed_name']});
  const old=store.listSessionTurns('s')[1];
  expect(()=>assertMemorySourcesEligible(store,{evidence:[text],contextTurns:[old]})).toThrow(/待确认/);
  expect(readRecognitionEvidence(store,turn)?.mode).toBe('single-pass');
 } finally {store.close();}
});
