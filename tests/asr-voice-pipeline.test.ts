import {expect,it,vi} from 'vitest';
import {createServer} from 'node:http';
import {once} from 'node:events';
import WebSocket from 'ws';
import {ConversationStore} from '../server/store.js';
vi.mock('../server/ark-speech.js',()=>({describeSpeechError:(e:unknown)=>String(e),transcribePcm:vi.fn(),synthesizeSpeechStream:vi.fn(async function*(){yield Buffer.from([0,0]);})}));
vi.mock('../server/chat.js',()=>({completeChat:vi.fn(async(input:any)=>{const text=JSON.parse(input.user).rawText;return{text:JSON.stringify({spans:['岑砚舟','栖蘅园'].filter(w=>text.includes(w)).map(text=>({text,kind:'name'}))})};}),openChatStream:vi.fn()}));
import {transcribePcm} from '../server/ark-speech.js';
import {completeChat,openChatStream} from '../server/chat.js';
import {attachVoiceServer} from '../server/voice.js';
import {readRecognitionEvidence} from '../server/asr-evidence.js';

it('captures single-pass normal, search-wait and interruption audio, persists evidence before queueing, and preserves the original text',async()=>{
 const store=new ConversationStore(':memory:');const server=createServer();const messages:any[]=[];let releaseSearch=()=>{};
 const enqueued:any[]=[];
 const wss=attachVoiceServer({server,env:{SUMOER_TTS_PROVIDER:'doubao',DOUBAO_SPEECH_API_KEY:'test',DOUBAO_TTS_SPEAKER:'test'},getPersona:()=>'',store,
  memory:{recall:async()=>({facts:[],preferences:[]})} as any,dreams:{holdSession:()=>()=>{}} as any,
  explicitMemories:{enqueue:(id:string,session:string,text:string)=>{const turn=store.listSessionTurns(session).find(t=>t.operationId===id)!;expect(readRecognitionEvidence(store,turn)?.rawText).toBe(text);enqueued.push(turn);}} as any});
 server.listen(0,'127.0.0.1');await once(server,'listening');const client=new WebSocket('ws://127.0.0.1:'+(server.address() as any).port+'/api/voice');client.on('message',b=>messages.push(JSON.parse(b.toString())));await once(client,'open');
 const wait=async(predicate:(m:any)=>boolean)=>{let found:any;await vi.waitFor(()=>{found=messages.find(predicate);expect(found).toBeTruthy();});return found;};
 const send=(extra:any={})=>client.send(JSON.stringify({type:'utterance',sessionId:'s',audio:'AQI=',...extra}));
 vi.mocked(openChatStream).mockImplementation(async()=>({provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){yield '好。';})()}));
 try {
  vi.mocked(transcribePcm).mockReset().mockResolvedValueOnce('我的朋友叫岑砚舟。');send();
  const first=await wait(m=>m.type==='response_end');expect(enqueued[0].recognition?.status).toBe('clear');expect(readRecognitionEvidence(store,enqueued[0])?.mode).toBe('single-pass');expect(completeChat).not.toHaveBeenCalled();expect(transcribePcm).toHaveBeenCalledTimes(1);expect(vi.mocked(openChatStream).mock.calls[0][0].system).toContain('你收到的是转写文本');
  vi.mocked(transcribePcm).mockResolvedValueOnce('我住在栖蘅园。');
  send({utteranceId:'new-place',interruptionResponseId:first.responseId,finalize:true});
  await wait(m=>m.type==='interruption_result'&&m.utteranceId==='new-place'&&m.confirmed);
  client.send(JSON.stringify({type:'interruption_commit',responseId:first.responseId,utteranceId:'new-place'}));
  await wait(m=>m.type==='response_end'&&m.responseId!==first.responseId);
  expect(readRecognitionEvidence(store,enqueued[1])).toMatchObject({mode:'single-pass',status:'clear',rawText:'我住在栖蘅园。'});expect(completeChat).not.toHaveBeenCalled();expect(transcribePcm).toHaveBeenCalledTimes(2);
  const pending=new Promise<void>(resolve=>{releaseSearch=resolve;});vi.mocked(openChatStream).mockImplementation(async input=>{input.onSearchPhase?.('search_quick','probe');return{provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){await pending;yield '结果。';})()};});
  vi.mocked(transcribePcm).mockResolvedValueOnce('帮我搜索天气。').mockResolvedValueOnce('查好了吗？');send();await wait(m=>m.stage==='search_quick');send();
  await wait(m=>m.type==='transcript'&&m.text==='查好了吗？');
  const users=store.listSessionTurns('s').filter(t=>t.role==='user');expect(users.map(t=>t.content)).toEqual(['我的朋友叫岑砚舟。','我住在栖蘅园。','帮我搜索天气。','查好了吗？']);
  expect(users.every(t=>Boolean(readRecognitionEvidence(store,t)))).toBe(true);expect(completeChat).not.toHaveBeenCalled();expect(transcribePcm).toHaveBeenCalledTimes(4);
  releaseSearch();
 } finally {releaseSearch();client.close();await once(client,'close');await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));store.close();}
});
