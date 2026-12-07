import {afterEach,expect,it,vi} from 'vitest';
import {ConversationStore} from '../server/store.js';
import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {learnAsrConfirmation} from '../server/asr-confirmation.js';
import {readRecognitionVocabulary} from '../server/asr-context.js';
import {readRecognitionEvidence} from '../server/asr-evidence.js';
const stores:ConversationStore[]=[];afterEach(()=>stores.splice(0).forEach(s=>s.close()));
function setup(){const s=new ConversationStore(':memory:');stores.push(s);const pcm=Buffer.from('unseen-name');const rawText='我的同事叫林燕州。';s.appendVoiceTurn('s',rawText,'r1',{id:'v1',sessionId:'s',rawText,status:'pending',spans:[{text:'林燕州',kind:'name'}],secondText:rawText,audioSha256:createHash('sha256').update(pcm).digest('hex'),audioGzipBase64:gzipSync(pcm).toString('base64'),reasons:['unconfirmed_name'],createdAt:new Date().toISOString()});const turn=s.listSessionTurns('s')[0];const question='这个名字准确写法是什么？';s.setState('mem0.asr-clarification.v1.r1',JSON.stringify({sessionId:'s',turnId:turn.id,rawText,question,status:'pending'}));s.appendTurn('s','assistant',question);return{s,turn};}
it('learns an unseen spelling from the actual answer while the wrong original stays pending and unchanged',async()=>{
 const {s,turn}=setup();const userText='正确的名字是林砚舟，我的同事叫林砚舟。';s.appendTurn('s','user',userText,undefined,undefined,'r2');const analyze=vi.fn(async()=>JSON.stringify({answersQuestion:true,terms:['林砚舟']}));
 expect(await learnAsrConfirmation(s,{sessionId:'s',responseId:'r2',userText},analyze)).toContain('字形');
 expect(readRecognitionVocabulary(s)[0]).toMatchObject({word:'林砚舟',sourceId:'turn:3',confirmation:userText});
 expect(readRecognitionEvidence(s,turn)?.status).toBe('pending');expect(s.listSessionTurns('s')[0].content).toBe(turn.content);
 const history=JSON.parse(s.getState('memory.asr-confirmations.v1.'+turn.id)!);expect(history[0]).toMatchObject({questionTurnId:2,answerTurnId:3,answerOriginal:userText,targetRecognitionId:'v1'});
 await learnAsrConfirmation(s,{sessionId:'s',responseId:'r2',userText},analyze);expect(readRecognitionVocabulary(s)).toHaveLength(1);
});
it('rejects guessed words, unrelated replies, and a question that was never actually sent',async()=>{
 const {s}=setup();s.appendTurn('s','assistant','先聊别的。');const userText='正确的名字是林砚舟。';s.appendTurn('s','user',userText,undefined,undefined,'r2');const analyze=vi.fn(async()=>JSON.stringify({answersQuestion:true,terms:['林砚舟']}));
 expect(await learnAsrConfirmation(s,{sessionId:'s',responseId:'r2',userText},analyze)).toBeUndefined();expect(analyze).not.toHaveBeenCalled();expect(readRecognitionVocabulary(s)).toEqual([]);
});
it('does not accept an uncertain spoken answer as its own spelling confirmation',async()=>{
 const {s}=setup();const pcm=Buffer.from('another');const userText='正确的名字是林砚舟。';s.appendVoiceTurn('s',userText,'r2',{id:'v2',sessionId:'s',rawText:userText,status:'pending',spans:[{text:'林砚舟',kind:'name'}],secondText:userText,audioSha256:createHash('sha256').update(pcm).digest('hex'),audioGzipBase64:gzipSync(pcm).toString('base64'),reasons:['unconfirmed_name'],createdAt:new Date().toISOString()});
 expect(await learnAsrConfirmation(s,{sessionId:'s',responseId:'r2',userText},async()=>JSON.stringify({answersQuestion:true,terms:['林砚舟']}))).toBeUndefined();expect(readRecognitionVocabulary(s)).toEqual([]);
});
