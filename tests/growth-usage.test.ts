import {afterEach, expect, it, vi} from 'vitest';
import {createServer} from 'node:http';
import {once} from 'node:events';
import WebSocket from 'ws';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ConversationStore} from '../server/store.js';
import {GrowthResponseScope, consumeGrowthRecords, getGrowthResponseReceipt, growthRecordToken} from '../server/growth/response-scope.js';
import {runChatTurn} from '../server/chat-turn.js';
import {attachVoiceServer} from '../server/voice.js';

vi.mock('../server/asr-evidence.js',async importOriginal=>({...await importOriginal<typeof import('../server/asr-evidence.js')>(),reviewVoiceRecognition:vi.fn((await import('./fixtures/voice-recognition.js')).clearVoiceReview)}));
vi.mock('../server/ark-speech.js',()=>({describeSpeechError:(error:unknown)=>String(error),transcribePcm:async()=>'聊聊今天',synthesizeSpeechStream:async function*(){yield Buffer.from([0,0,1,0]);}}));
vi.mock('../server/chat.js',()=>({openChatStream:async()=>({provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){yield '简短回答。';})()})}));

const cleanup:Array<()=>void>=[];
afterEach(()=>{while(cleanup.length)cleanup.pop()!();});
function fixture(){
  const dir=mkdtempSync(join(tmpdir(),'growth-usage-')),path=join(dir,'db.sqlite');
  const store=new ConversationStore(path),db=new DatabaseSync(path);
  cleanup.push(()=>{db.close();store.close();rmSync(dir,{recursive:true,force:true});});
  store.appendTurn('original','user','我喜欢短一些的回答。');
  const source=store.growth.source(store.listSessionTurns('original')[0].id)!;
  const record=store.growth.commit({idempotencyKey:'preference',kind:'preference',content:'偏好简短',sources:[source],assessment:{decision:{decision:'direct'}}}).record;
  const scope=new GrowthResponseScope(()=>{});cleanup.push(()=>scope.dispose());
  const consume=()=>consumeGrowthRecords([record],id=>store.growth.get(id));
  const usages=()=>db.prepare('SELECT * FROM growth_response_usage ORDER BY turn_id').all();
  return {store,db,record,source,scope,consume,usages};
}

it('records supplied growth context in the real text commit and never adds usage on retry',async()=>{
  const {store,record,consume,usages}=fixture();
  const dependencies={
    recall:async()=>({facts:[],preferences:[]}),buildSystem:()=>{consume();return '上下文';},
    listHistory:()=>[],appendTurn:()=>{},queueExplicitMemory:()=>{},saveLatency:()=>{},
    completedTurn:(id:string,hash:string)=>store.completedChatTurn(id,hash),
    commitTurn:(id:string,hash:string,user:string,result:any)=>store.commitChatTurn(id,hash,user,result),
    openStream:async()=>({provider:'deepseek' as const,metadata:{sources:[]},deltas:(async function*(){yield '好的，我会简短回答。';})()}),
  };
  const input={sessionId:'text',responseId:'response',text:'聊聊今天',provider:'auto' as const,sleepMode:false,contextRounds:2};
  await runChatTurn(input,dependencies);
  const assistant=store.listSessionTurns('text').find(turn=>turn.role==='assistant')!;
  expect(usages()).toEqual([{turn_id:assistant.id,claim_id:record.id,source_token:growthRecordToken(record)}]);
  await runChatTurn(input,dependencies);expect(usages()).toHaveLength(1);
});

it('rolls back both response and usage when its final receipt is rejected',()=>{
  const {store,db,scope,consume,usages}=fixture();
  db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON chat_turn_receipts BEGIN SELECT RAISE(ABORT,'rejected'); END");
  expect(()=>scope.run(()=>{consume();store.commitChatTurn('r','hash','问',{sessionId:'s',provider:'deepseek',text:'答',memories:[],sources:[]});})).toThrow('rejected');
  expect(store.listSessionTurns('s')).toEqual([]);expect(usages()).toEqual([]);
  db.exec('DROP TRIGGER fail_receipt');
  db.exec("CREATE TRIGGER fail_usage BEFORE INSERT ON growth_response_usage BEGIN SELECT RAISE(ABORT,'usage rejected'); END");
  expect(()=>scope.run(()=>{consume();store.appendTurn('s','assistant','答');})).toThrow('usage rejected');
  expect(store.listSessionTurns('s')).toEqual([]);expect(usages()).toEqual([]);
});

it('carries a voice scope outside async storage and preserves interrupted playback without claiming heard audio',()=>{
  const {store,scope,consume,usages}=fixture();
  scope.run(consume);expect(getGrowthResponseReceipt()).toEqual([]);
  const playback={interrupted:true,incomplete:true,spokenPrefix:'短'};
  expect(store.appendTurn('voice','assistant','短回答未播完',undefined,playback,'v',scope.receipt())).toBe(true);
  expect(store.listSessionTurns('voice')[0].playback).toEqual(playback);expect(usages()).toHaveLength(1);
  expect(store.appendTurn('voice','assistant','后到的完整回答',undefined,undefined,'v',scope.receipt())).toBe(false);
  expect(usages()).toHaveLength(1);expect(store.listSessionTurns('voice')[0].playback).toEqual(playback);
});

it('persists actual websocket voice playback with its previously prepared growth scope',async()=>{
  const {store,consume,usages}=fixture();const server=createServer();
  const wss=attachVoiceServer({server,store,env:{SUMOER_TTS_PROVIDER:'doubao',DOUBAO_SPEECH_API_KEY:'test',DOUBAO_TTS_SPEAKER:'test',MIMO_API_KEY:'test'},
    getPersona:()=> 'persona',memory:{recall:async()=>({facts:[],preferences:[]}),getStandingContext:()=>{consume();return '成长上下文';}} as any,
    dreams:{holdSession:()=>()=>{}} as any,explicitMemories:{enqueue:()=>{}} as any});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const address=server.address();if(!address||typeof address==='string')throw Error('missing test port');
  const client=new WebSocket(`ws://127.0.0.1:${address.port}/api/voice`),messages:any[]=[];
  client.on('message',data=>messages.push(JSON.parse(data.toString())));
  try{
    await once(client,'open');
    client.send(JSON.stringify({type:'utterance',audio:'AQI=',sessionId:'websocket',provider:'mimo',sleepMode:false,contextRounds:2}));
    await vi.waitFor(()=>expect(messages.some(message=>message.type==='response_end')).toBe(true));
    expect(usages()).toEqual([]);
    const response=messages.find(message=>message.type==='response_end');
    client.send(JSON.stringify({type:'playback_complete',responseId:response.responseId}));
    await vi.waitFor(()=>expect(usages()).toHaveLength(1));
    const assistant=store.listSessionTurns('websocket').find(turn=>turn.role==='assistant')!;
    expect(usages()[0].turn_id).toBe(assistant.id);expect(assistant.content).toBe('简短回答。');
    client.send(JSON.stringify({type:'playback_complete',responseId:response.responseId}));
    await vi.waitFor(()=>expect(store.listSessionTurns('websocket')).toHaveLength(2));
    expect(usages()).toHaveLength(1);
  }finally{
    client.close();await once(client,'close');
    await new Promise<void>(resolve=>wss.close(()=>resolve()));
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

it('keeps historical supplied-context evidence but excludes invalid, empty, user and unscoped saves',()=>{
  const {store,db,record,source,scope,consume,usages}=fixture();
  scope.run(consume);const captured=scope.receipt();
  store.appendTurn('s','assistant','已保存回答',undefined,undefined,'saved',captured);
  store.appendTurn('s','user','用户原话',undefined,undefined,'user',captured);
  store.appendTurn('s','assistant','   ',undefined,undefined,'empty',captured);
  store.appendTurn('s','assistant','无相关上下文',undefined,undefined,'unscoped');
  expect(usages()).toHaveLength(1);
  db.prepare('UPDATE turns SET content=? WHERE id=?').run('纠正后的偏好',source.turnId);
  expect(store.growth.get(record.id)).toBeUndefined();expect(scope.receipt()).toEqual([]);
  store.appendTurn('s','assistant','过期上下文',undefined,undefined,'stale',captured);
  expect(usages()).toHaveLength(1);
  expect(usages()[0].source_token).toBe(growthRecordToken(record));
});
