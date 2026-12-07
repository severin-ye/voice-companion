import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { ConversationStore } from '../server/store.js';
const streams = vi.hoisted(() => [] as any[]);
vi.mock('../server/voice/streaming-asr.js', () => ({ startStreamingRecognition: vi.fn(() => {
  let resolve!: (s: string) => void, reject!: (e: Error) => void;
  const result = new Promise<string>((yes,no)=>{resolve=yes;reject=no;}); void result.catch(()=>{});
  const stream = { result, write:vi.fn(), end:vi.fn(()=>resolve('用户家的猫叫什么名字？')), cancel:vi.fn(()=>reject(new DOMException('cancelled','AbortError'))) };
  streams.push(stream); return stream;
}) }));
vi.mock('../server/chat.js', () => ({ completeChat:vi.fn(),openChatStream:vi.fn() }));
vi.mock('../server/speech-synthesis.js', () => ({ synthesizeConfiguredSpeech:vi.fn(async function*(){yield Buffer.alloc(480,7);}) }));
vi.mock('../server/asr-evidence.js', async original => ({...await original<typeof import('../server/asr-evidence.js')>(), reviewVoiceRecognition:vi.fn((await import('./fixtures/voice-recognition.js')).clearVoiceReview)}));
import { openChatStream } from '../server/chat.js';
import { synthesizeConfiguredSpeech } from '../server/speech-synthesis.js';
import { attachVoiceServer } from '../server/voice.js';
import { readRecognitionEvidence } from '../server/asr-evidence.js';
import { resolveVoiceEngine } from '../server/voice/engine.js';

it('routes real SDK through production WS/context/memory and requires client playback receipt', async () => {
  streams.length=0;
  const copyPath=process.env.SUMOER_ACCEPTANCE_COPY_DB;
  if(copyPath && !realpathSync(copyPath).replaceAll('\\','/').includes('/.runtime/livekit-business/state-copy/')) throw Error('Acceptance requires a dedicated state copy');
  const fingerprint=(path:string,maxId?:number,keys?:string[])=>{
    const db=new DatabaseSync(path,{readOnly:true});
    try {
      const last=maxId??Number((db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM turns').get() as any).id);
      const states=keys ? keys.map(key=>db.prepare('SELECT * FROM app_state WHERE key=?').get(key)) : db.prepare("SELECT * FROM app_state WHERE key!='sumoer.call-diagnostics.v1' ORDER BY key").all();
      const diagnostics=JSON.parse(String((db.prepare("SELECT value FROM app_state WHERE key='sumoer.call-diagnostics.v1'").get() as any)?.value||'[]'));
      const rows=db.prepare('SELECT * FROM turns WHERE id<=? ORDER BY id').all(last);
      const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
      return {maxId:last,keys:keys??states.map((row:any)=>row.key),stateHash:hash(states),turnHash:hash(rows),turnCount:rows.length,diagnostics};
    } finally { db.close(); }
  };
  const before=copyPath?fingerprint(copyPath):undefined;
  const store=new ConversationStore(copyPath||':memory:'); const server=createServer();
  const sessionId='isolated-livekit-business-1104';
  expect(store.listSessionTurns(sessionId)).toHaveLength(0);
  if(!copyPath)store.setState('sumoer.owner-prompt.v1','fixture-owner-locked-unchanged');
  const ownerBefore=store.getState('sumoer.owner-prompt.v1');
  const queryMemory=vi.fn(async()=>({status:'success',data:{sources:[{id:'cat',content:'猫叫栗子。'}]}}));
  const prepare=vi.fn(async()=>undefined); const enqueue=vi.fn();
  vi.mocked(openChatStream).mockImplementation(async input=>{
    expect(input.system).toContain('业务人设'); expect(input.system).toContain('所有者规则');
    await input.agent!.queryMemory!('用户家的猫 名字',3,new AbortController().signal);
    return {provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){yield '用户家的猫叫栗子。';})()};
  });
  const wss=attachVoiceServer({server,env:{SUMOER_VOICE_ENGINE:'livekit',DOUBAO_SPEECH_API_KEY:'fixture',SUMOER_TTS_PROVIDER:'doubao',DOUBAO_TTS_SPEAKER:'zh_female_vv_uranus_bigtts'},
    getPersona:()=> '业务人设',getOwnerPrompt:()=> '所有者规则',store,
    memory:{queryMemory,prepareMemoryTurn:prepare,recall:async()=>({facts:[],preferences:[]})} as any,
    dreams:{holdSession:()=>()=>{}} as any,explicitMemories:{enqueue} as any});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const client=new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/api/voice`);
  const messages:any[]=[]; client.on('message',raw=>messages.push(JSON.parse(raw.toString())));
  try {
    await once(client,'open');
    client.send(JSON.stringify({type:'utterance',sessionId,utteranceId:'u',audio:Buffer.alloc(640,1).toString('base64')}));
    await vi.waitFor(()=>expect(streams).toHaveLength(1));
    expect(streams[0].write).toHaveBeenCalledOnce(); expect(streams[0].end).not.toHaveBeenCalled(); expect(openChatStream).not.toHaveBeenCalled();
    client.send(JSON.stringify({type:'utterance',sessionId,utteranceId:'u',append:true,audio:Buffer.alloc(320,2).toString('base64')}));
    client.send(JSON.stringify({type:'utterance_finalize',sessionId,utteranceId:'u',endedAt:Date.now()}));
    await vi.waitFor(()=>expect(messages.some(m=>m.type==='response_end'||m.type==='error')).toBe(true),{timeout:12000});
    expect(messages.filter(m=>m.type==='error')).toEqual([]);
    expect(streams[0].write).toHaveBeenCalledTimes(2); expect(streams[0].end).toHaveBeenCalledOnce();
    expect(queryMemory).toHaveBeenCalledWith('用户家的猫 名字',3,expect.any(AbortSignal),{sessionId});
    expect(enqueue).toHaveBeenCalledOnce();
    const user=store.listSessionTurns(sessionId).find(t=>t.role==='user')!;
    expect(readRecognitionEvidence(store,user)).toBeDefined();
    expect(store.listSessionTurns(sessionId).filter(t=>t.role==='assistant')).toHaveLength(0);
    const audio=messages.find(m=>m.type==='audio'); expect(audio).toMatchObject({format:'pcm_s16le',sampleRate:24000,sequence:0});
    expect(Buffer.from(audio.audio,'base64')).toEqual(Buffer.alloc(480,7));
    expect(vi.mocked(synthesizeConfiguredSpeech).mock.calls[0][0].env.DOUBAO_TTS_SPEAKER).toBe('zh_female_vv_uranus_bigtts');
    client.send(JSON.stringify({type:'playback_complete',responseId:audio.responseId}));
    await vi.waitFor(()=>expect(store.listSessionTurns(sessionId).filter(t=>t.role==='assistant')).toHaveLength(1));
    expect(store.getState('sumoer.owner-prompt.v1')).toBe(ownerBefore);
    client.send(JSON.stringify({type:'utterance',sessionId,utteranceId:'stale',interruptionResponseId:'missing-response',finalize:true,audio:'AQI='}));
    await vi.waitFor(()=>expect(streams).toHaveLength(2));
    await vi.waitFor(()=>expect(streams[1].cancel).toHaveBeenCalledOnce());
    client.send(JSON.stringify({type:'utterance',sessionId,utteranceId:'unfinished',audio:'AQI='}));
    await vi.waitFor(()=>expect(streams).toHaveLength(3));
    client.close(); await once(client,'close');
    await vi.waitFor(()=>expect(streams[2].cancel).toHaveBeenCalledOnce());
    expect(store.listSessionTurns(sessionId).filter(t=>t.role==='user')).toHaveLength(1);
  } finally {
    if(client.readyState!==WebSocket.CLOSED){client.close();await once(client,'close');}
    await new Promise<void>(r=>wss.close(()=>r())); await new Promise<void>(r=>server.close(()=>r())); store.close();
    if(copyPath&&before){
      const after=fingerprint(copyPath,before.maxId,before.keys);
      expect(after.stateHash).toBe(before.stateHash); expect(after.turnHash).toBe(before.turnHash);
      expect(after.diagnostics.slice(0,-1)).toEqual(before.diagnostics.slice(-255));
      expect(after.diagnostics.at(-1).event).toBe('ws_closed');
      writeFileSync(join(dirname(copyPath),'preservation.json'),JSON.stringify({oldTurnCount:before.turnCount,oldStateCount:before.keys.length,oldStateHash:before.stateHash,oldTurnHash:before.turnHash,preserved:true,providers:'offline fixtures; real LiveKit SDK and production store/WS',physicalPlayback:false},null,2));
    }
  }
},15000);

it('defaults to existing engine and rejects misspelled rollout selection',()=>{
  expect(resolveVoiceEngine({})).toBe('legacy'); expect(resolveVoiceEngine({SUMOER_VOICE_ENGINE:'livekit'})).toBe('livekit');
  expect(()=>resolveVoiceEngine({SUMOER_VOICE_ENGINE:'livkit'})).toThrow();
});
