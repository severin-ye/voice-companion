import {expect,it,vi} from 'vitest';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import WebSocket from 'ws';
// Return a synchronous renderer factory, matching the deployed engine contract.
vi.mock('../server/voice/engine.js',async()=>{const module=await import('../server/voice/reply-stream.js');return {resolveVoiceEngine:()=> 'livekit',prepareVoiceEngine:async()=>{},voiceReplyRenderer:()=>module.streamVoiceReply};});
vi.mock('../server/voice/streaming-asr.js',()=>({startStreamingRecognition:vi.fn()}));
vi.mock('../server/ark-speech.js',()=>({describeSpeechError:(error:unknown)=>String(error),transcribePcm:vi.fn(),synthesizeSpeechStream:async function*(){yield Buffer.alloc(4800);}}));
vi.mock('../server/chat.js',()=>({assessOptionalQuestion:async()=>false,openChatStream:vi.fn(async()=>({provider:'mock',metadata:{sources:[]},deltas:(async function*(){yield '这句话已安全收到。';})()}))}));
import {startStreamingRecognition} from '../server/voice/streaming-asr.js';
import {openChatStream} from '../server/chat.js';
import {ConversationStore} from '../server/store.js';
import {attachVoiceServer} from '../server/voice.js';

it('retries a persisted inbox frame when streaming ASR write fails after delivery_ack',async()=>{
 let instances=0;
 vi.mocked(startStreamingRecognition).mockImplementation(()=>{
  instances++;const fail=instances===1;let resolve!:(text:string)=>void;const result=new Promise<string>(r=>{resolve=r;});
  return {result,write:()=>{if(fail)throw Error('ASR socket disconnected');},end:()=>resolve('这是原句'),cancel:()=>{}} as any;
 });
 const dir=mkdtempSync(join(tmpdir(),'sumoer-asr-recovery-')),store=new ConversationStore(join(dir,'conversation.db')),server=createServer();
 const wss=attachVoiceServer({server,env:{SUMOER_VOICE_ENGINE:'livekit',SUMOER_TTS_PROVIDER:'doubao',DOUBAO_SPEECH_API_KEY:'test',DOUBAO_TTS_SPEAKER:'test'},getPersona:()=>'',memory:{recall:async()=>({facts:[],preferences:[]}),queryMemory:async()=>({status:'empty'})} as any,store,dreams:{holdSession:()=>()=>{}} as any,explicitMemories:{enqueue:()=>{}} as any});
 server.listen(0,'127.0.0.1');await once(server,'listening');const client=new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/api/voice`),messages:any[]=[];client.on('message',raw=>messages.push(JSON.parse(String(raw))));await once(client,'open');
 try{
  client.send(JSON.stringify({type:'session_attach',sessionId:'call',recoveryVersion:1,afterEventId:0}));await vi.waitFor(()=>expect(messages.some(x=>x.type==='recovery_attached')).toBe(true));
  client.send(JSON.stringify({type:'utterance',sessionId:'call',utteranceId:'u',deliveryId:'pcm',chunkIndex:0,chunkCount:1,finalize:true,audio:Buffer.alloc(320).toString('base64')}));
  await vi.waitFor(()=>expect(messages.some(x=>x.type==='delivery_ack')).toBe(true));
  await vi.waitFor(()=>expect(messages.some(x=>x.type==='response_end')).toBe(true),{timeout:2500});
  expect(instances).toBe(2);expect(openChatStream).toHaveBeenCalledTimes(1);expect(messages.filter(x=>x.type==='error')).toEqual([]);expect(store.listSessionTurns('call').map(x=>x.role)).toEqual(['user','assistant']);expect(store.recoveryGet<any>('voice.inbox','call:pcm').status).toBe('applied');
 }finally{
  client.terminate();for(const c of wss.clients)c.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));store.close();rmSync(dir,{recursive:true,force:true});
 }
});
