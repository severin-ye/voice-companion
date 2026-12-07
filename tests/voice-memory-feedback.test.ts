vi.mock('../server/asr-evidence.js',async importOriginal=>({...await importOriginal<typeof import('../server/asr-evidence.js')>(),reviewVoiceRecognition:vi.fn((await import('./fixtures/voice-recognition.js')).clearVoiceReview)}));
import { createServer } from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { expect, it, vi } from 'vitest';
import { conversationHistory } from '../server/conversation-context.js';
import { memoryWriteReceipt } from '../shared/memory-write.js';

vi.mock('../server/chat.js', () => ({ openChatStream: vi.fn() }));
vi.mock('../server/ark-speech.js', () => ({
  describeSpeechError: () => 'speech failure', transcribePcm: async () => '记住刚才的计划',
  synthesizeSpeechStream: vi.fn(async function* () { yield Buffer.from([0, 0]); }),
}));
import { openChatStream } from '../server/chat.js';
import { synthesizeSpeechStream } from '../server/ark-speech.js';
import { attachVoiceServer } from '../server/voice.js';

it('carries prepared reason and question over the real voice socket without another write', async () => {
  const feedback = '这条还没有保存：具体日期不明确。回国日期是十二月一日吗？';
  const prepare = vi.fn(async (_input: any) => ({ receipt: memoryWriteReceipt({ rejected: 1 }), feedback, systemContext: '日期待确认，不能声称已保存' }));
  const ensure = vi.fn(async (_input: any) => memoryWriteReceipt({ rejected: 1 }));
  const queryMemory=vi.fn(async()=>({status:'empty' as const,data:{sources:[]}}));
  vi.mocked(openChatStream).mockImplementation(async input => {
    expect(prepare).toHaveBeenCalledOnce();
    expect(input.system).toContain('日期待确认');
    await input.agent!.queryMemory!('书稿',3,new AbortController().signal);
    expect(queryMemory).toHaveBeenCalledWith('书稿',3,expect.any(AbortSignal),{sessionId:'memory-session'});
    return { provider: 'mimo', metadata: { sources: [] }, deltas: (async function* () { yield '用户。'; })() };
  });
  const priorAssistant = {id:1,sessionId:'memory-session',createdAt:'2026-11-04T00:00:00Z',role:'assistant' as const,content:'第一句。还没有播完的后半句。',
    playback:{interrupted:true,incomplete:true,spokenPrefix:'第一句。',modelTextOffset:4}};
  expect(conversationHistory([priorAssistant])[0].content).not.toBe(priorAssistant.content);
  const turns: any[] = [priorAssistant];
  const server = createServer();
  const wss = attachVoiceServer({ server, env: { SUMOER_TTS_PROVIDER:'doubao', DOUBAO_SPEECH_API_KEY: 'test-key', DOUBAO_TTS_SPEAKER: 'test-speaker' }, getPersona: () => 'persona',
    memory: { queryMemory, prepareMemoryTurn: prepare, ensureTurnMemory: ensure, recall: async () => ({ facts: [], preferences: [] }) } as any,
    store: { listContextTurns: () => turns, listSessionTurns: () => turns,
      appendVoiceTurn: (_s:string,content:string)=>{turns.push({role:'user',content});return true;},
      appendTurn: (_s: string, role: string, content: string) => { turns.push({ role, content }); },
      saveTurnLatency: () => {}, updateTurnLatencyClient: () => {},
    } as any, dreams: { holdSession: () => () => {} } as any, explicitMemories: { enqueue: () => {} } as any,
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw Error('missing port');
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/voice`);
  const messages: any[] = [];
  client.on('message', raw => messages.push(JSON.parse(raw.toString())));
  try {
    await once(client, 'open');
    client.send(JSON.stringify({ type: 'utterance', audio: 'AQI=', sessionId: 'memory-session', provider: 'mimo' }));
    await vi.waitFor(() => expect(messages.some(m => m.type === 'response_end' || m.type === 'error')).toBe(true));
    expect(messages.filter(m => m.type === 'error')).toEqual([]);
    expect(messages.filter(m => m.type === 'transcript' && m.role === 'assistant').at(-1)?.text).toContain(feedback);
    expect(vi.mocked(synthesizeSpeechStream).mock.calls.map(c => c[0].text).join('')).toContain('回国日期是十二月一日吗');
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'memory-session', userText: '记住刚才的计划' }));
    expect(prepare.mock.calls[0][0].turns[0]).toEqual(priorAssistant);
    if (ensure.mock.calls.length) expect(ensure.mock.calls[0][0].turns[0]).toEqual(priorAssistant);
    // No unconfirmed completion was spoken. Background observation reuses its
    // response-key receipt in the real service; the guard starts no extra write.
    expect(ensure.mock.calls.length).toBeLessThanOrEqual(1);
  } finally {
    client.close(); await once(client, 'close');
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('keeps the real socket responsive when preparation is slow and discards its late foreground result', async () => {
 let finish!: (value:any)=>void;
 const prepare=vi.fn(()=>new Promise<any>(resolve=>{finish=resolve;}));
 const ensure=vi.fn(async()=>memoryWriteReceipt({}));
 vi.mocked(openChatStream).mockImplementation(async()=>({provider:'mimo',metadata:{sources:[]},deltas:(async function*(){yield '我已经记住了。我们继续说话。';})()}));
 const server=createServer();
 const turns:any[]=[];
 const wss=attachVoiceServer({server,env:{SUMOER_TTS_PROVIDER:'doubao',DOUBAO_SPEECH_API_KEY:'test-key',DOUBAO_TTS_SPEAKER:'test-speaker'},getPersona:()=> 'persona',
  memory:{prepareMemoryTurn:prepare,ensureTurnMemory:ensure,recall:async()=>({facts:[],preferences:[]})} as any,
  store:{listContextTurns:()=>turns,listSessionTurns:()=>turns,appendVoiceTurn:(_s:string,content:string)=>{turns.push({role:'user',content});return true;},appendTurn:()=>{},saveTurnLatency:()=>{},updateTurnLatencyClient:()=>{}} as any,
  dreams:{holdSession:()=>()=>{}} as any,explicitMemories:{enqueue:()=>{}} as any});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const address=server.address();if(!address||typeof address==='string')throw Error('port');
 const client=new WebSocket(`ws://127.0.0.1:${address.port}/api/voice`);
 const messages:any[]=[];client.on('message',raw=>messages.push(JSON.parse(raw.toString())));
 try {
  await once(client,'open');
  client.send(JSON.stringify({type:'utterance',audio:'AQI=',sessionId:'slow-voice',provider:'mimo'}));
  await vi.waitFor(()=>expect(prepare).toHaveBeenCalledOnce());
  await vi.waitFor(()=>expect(messages.some(m=>m.type==='response_end')).toBe(true),{timeout:10000});
  expect(messages.filter(m=>m.type==='error')).toEqual([]);
  expect(messages.some(m=>m.type==='audio')).toBe(true);
  const text=messages.filter(m=>m.type==='transcript'&&m.role==='assistant').at(-1)?.text;
  expect(text).toContain('还在核对');expect(text).not.toContain('已经记住');
  expect(ensure).not.toHaveBeenCalled();
  const count=messages.length;finish({feedback:'迟到的成功不应播出'});
  await new Promise(resolve=>setTimeout(resolve,30));expect(messages).toHaveLength(count);
 } finally {
  finish?.({});client.close();await once(client,'close');
  await new Promise<void>(resolve=>wss.close(()=>resolve()));await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
},15000);
