import { createServer } from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { expect, it, vi } from 'vitest';
import { consumeGrowthRecords } from '../server/growth/response-scope.js';
import type { GrowthRecord } from '../server/growth/store.js';
vi.mock('../server/asr-evidence.js',async importOriginal=>({...await importOriginal<typeof import('../server/asr-evidence.js')>(),reviewVoiceRecognition:vi.fn((await import('./fixtures/voice-recognition.js')).clearVoiceReview)}));
vi.mock('../server/chat.js',()=>({openChatStream:vi.fn(async()=>({provider:'mock',metadata:{sources:[]},deltas:(async function*(){yield '用户，我记得这句话。';})()}))}));
vi.mock('../server/ark-speech.js',()=>({describeSpeechError:()=> 'speech failure',transcribePcm:async()=> '陪我聊聊',synthesizeSpeechStream:vi.fn(async function*(){yield Buffer.from([0,0]);})}));
import { attachVoiceServer } from '../server/voice.js';
it('sends supported interrupted notification if consumed growth is withdrawn during queued playback',async()=>{
 let current:GrowthRecord|undefined={id:'g',sequence:1,createdAt:'now',roots:['r'],active:true,idempotencyKey:'g',kind:'direct',content:'shared',assessment:{},sources:[{turnId:1,sessionId:'s',role:'user',content:'source',version:'v1',rootId:'r',delivery:'text'}]};
 const release=vi.fn(),turns:any[]=[];const server=createServer();
 const wss=attachVoiceServer({server,env:{SUMOER_TTS_PROVIDER:'doubao',DOUBAO_SPEECH_API_KEY:'test',DOUBAO_TTS_SPEAKER:'test'},getPersona:()=> 'persona',
  memory:{getStandingContext:()=>{consumeGrowthRecords([current!],()=>current);return {growth:['shared']};},recall:async()=>({facts:[],preferences:[]}),queryMemory:async()=>({status:'empty'})} as any,
  store:{listContextTurns:()=>turns,listSessionTurns:()=>turns,appendVoiceTurn:(_s:string,content:string)=>turns.push({role:'user',content}),appendTurn:(_s:string,role:string,content:string)=>turns.push({role,content}),saveTurnLatency:()=>{},updateTurnLatencyClient:()=>{}} as any,
  dreams:{holdSession:()=>release} as any,explicitMemories:{enqueue:()=>{}} as any});
 server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();if(!address||typeof address==='string')throw Error('port');
 const client=new WebSocket(`ws://127.0.0.1:${address.port}/api/voice`),messages:any[]=[];client.on('message',raw=>messages.push(JSON.parse(raw.toString())));
 try{
  await once(client,'open');client.send(JSON.stringify({type:'utterance',audio:'AQI=',sessionId:'s',provider:'mimo'}));
  await vi.waitFor(()=>expect(messages.some(m=>m.type==='response_end')).toBe(true));
  current=undefined;
  await vi.waitFor(()=>expect(messages.some(m=>m.type==='interrupted')).toBe(true));
  expect(release).toHaveBeenCalledTimes(1);expect(messages.filter(m=>m.type==='error')).toEqual([]);
 }finally{client.close();await once(client,'close');wss.close();server.close();await once(server,'close');}
});
