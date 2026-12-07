import {randomUUID,createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import type {VoiceRecognitionReview} from '../../server/asr-evidence.js';
// Lifecycle tests isolate risk assessment; asr-voice-pipeline covers the real review.
export async function clearVoiceReview(input:{rawText:string;pcm:Buffer;sessionId:string}):Promise<VoiceRecognitionReview>{
 return {id:randomUUID(),rawText:input.rawText,sessionId:input.sessionId,status:'clear',spans:[],reasons:[],createdAt:new Date().toISOString(),audioSha256:createHash('sha256').update(input.pcm).digest('hex'),audioGzipBase64:gzipSync(input.pcm).toString('base64')};
}
