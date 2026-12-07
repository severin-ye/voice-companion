import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import WebSocket from 'ws';
import {ConversationStore} from '../server/store.js';
import {RecoverableChat} from '../server/conversation-recovery.js';
import {attachVoiceServer} from '../server/voice.js';
vi.mock('../server/ark-speech.js',()=>({describeSpeechError:(error:unknown)=>String(error),transcribePcm:vi.fn(async()=> '陪我聊聊天'),synthesizeSpeechStream:vi.fn(async function*(){yield Buffer.alloc(4800);})}));
vi.mock('../server/chat.js',()=>({assessOptionalQuestion:vi.fn(async()=>false),openChatStream:vi.fn(async()=>({provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){yield '用户，第一句已经生成。';yield '第二句接着说。';})()}))}));
import {openChatStream} from '../server/chat.js';
import {synthesizeSpeechStream,transcribePcm} from '../server/ark-speech.js';
import {voiceResponseId,RecoverableVoiceSocket} from '../server/voice-recovery.js';
import {captureVoiceRecognition} from '../server/asr-evidence.js';
import {readCallDiagnostics} from '../server/call-diagnostics.js';
import {DatabaseSync} from 'node:sqlite';

const cleanup:Array<()=>void|Promise<void>>=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});
function database(){const dir=mkdtempSync(join(tmpdir(),'sumoer-recovery-'));cleanup.push(()=>rmSync(dir,{recursive:true,force:true}));return join(dir,'conversation.db');}
const turn={sessionId:'session',responseId:'request',text:'今天星期几',provider:'auto' as const,sleepMode:false,contextRounds:50};
const deps=(store:ConversationStore)=>({recall:vi.fn(async()=>({facts:[],preferences:[]})),buildSystem:()=>'',listHistory:()=>[],openStream:vi.fn(),appendTurn:()=>{},queueExplicitMemory:vi.fn(),saveLatency:()=>{},completedTurn:(id:string,h:string)=>store.completedChatTurn(id,h),commitTurn:(id:string,h:string,user:string,result:any)=>store.commitChatTurn(id,h,user,result)});
it('cannot complete another session response or delete its unplayed audio',async()=>{
 const h=await reliableHarness(),sessionId='other-session',responseId=voiceResponseId(sessionId,'u');
 h.store.appendTurn(sessionId,'assistant','尚未播出的回答。',undefined,{interrupted:false,incomplete:true,spokenPrefix:''},responseId);
 h.store.recoveryPut('voice.job',responseId,sessionId,{message:{sessionId,type:'utterance'},responseId,status:'done',attempt:1,partialText:'尚未播出的回答。'});
 h.store.recoveryPut('voice.event','other-audio',sessionId,{type:'audio',responseId,eventId:1,sequence:0,audio:'AAA='});
 h.client.send(JSON.stringify({type:'playback_complete',responseId,deliveryId:'wrong-session-completion'}));
 await vi.waitFor(()=>expect(h.messages.some(x=>x.type==='error'||x.type==='delivery_ack'&&x.deliveryId==='wrong-session-completion')).toBe(true));
 expect(h.store.recoveryGet('voice.completed',responseId)).toBeUndefined();
 expect(h.store.recoveryGet('voice.event','other-audio')).toBeDefined();
 expect(h.store.listSessionTurns(sessionId)[0].playback?.incomplete).toBe(true);
});
it('repairs a done checkpoint whose response_end event was not saved before a crash',()=>{
 const store=new ConversationStore(database());cleanup.push(()=>store.close());
 const responseId=voiceResponseId('call','u'),events:any[]=[];
 store.recoveryPut('voice.job',responseId,'call',{message:{sessionId:'call',type:'utterance'},responseId,status:'done',attempt:1,partialText:'已生成的回答。'});
 store.recoveryPut('voice.event','call:000000000001','call',{type:'audio',responseId,eventId:1,sequence:0,audio:'AAA='});
 const runtime=new RecoverableVoiceSocket(store);
 runtime.bind({readyState:1,send:(raw:string)=>events.push(JSON.parse(raw))} as any,'call');
 runtime.replay(0);
 expect(events.map(e=>e.type)).toEqual(['audio','response_end']);
 expect(store.recoveryList<any>('voice.event','call').some(e=>e.value.type==='response_end')).toBe(true);
});
it('SQLite reopen keeps early original and finished receipt, without another generation',async()=>{
 const path=database();let store=new ConversationStore(path);const first=deps(store),events:any[]=[];
 await new RecoverableChat(store,first).subscribe(turn,e=>events.push(e));
 expect(events.some(e=>e.type==='done')).toBe(true);expect(store.listSessionTurns('session')).toHaveLength(2);store.close();
 store=new ConversationStore(path);cleanup.push(()=>store.close());const second=deps(store),replayed:any[]=[];
 await new RecoverableChat(store,second).subscribe(turn,e=>replayed.push(e));
 expect(replayed.at(-1).type).toBe('done');expect(second.openStream).not.toHaveBeenCalled();expect(store.listSessionTurns('session')).toHaveLength(2);
});
it('persistent cancellation fences even an input not yet accepted across reopen',async()=>{
 const path=database();let store=new ConversationStore(path);new RecoverableChat(store,deps(store)).cancel('request','session');store.close();
 store=new ConversationStore(path);cleanup.push(()=>store.close());await expect(new RecoverableChat(store,deps(store)).subscribe(turn,()=>{})).rejects.toThrow('取消');
 expect(store.listSessionTurns('session')).toHaveLength(0);
});
it('real websocket reconnect acknowledges durable PCM once and retains it after database reopen',async()=>{
 const path=database(),store=new ConversationStore(path),server=createServer();
 const wss=attachVoiceServer({server,env:{},getPersona:()=>'',memory:{} as any,store,dreams:{holdSession:()=>()=>{}} as any,explicitMemories:{} as any});
 server.listen(0,'127.0.0.1');await once(server,'listening');const port=(server.address() as any).port;
 const clients:WebSocket[]=[];
 cleanup.push(async()=>{for(const c of clients)c.terminate();for(const c of wss.clients)c.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));store.close();});
 const connect=async()=>{const c=new WebSocket(`ws://127.0.0.1:${port}/api/voice`);clients.push(c);const messages:any[]=[];c.on('message',raw=>messages.push(JSON.parse(String(raw))));await once(c,'open');return {c,messages};};
 const waitFor=async(messages:any[],predicate:(x:any)=>boolean)=>{for(let i=0;i<100;i++){const found=messages.find(predicate);if(found)return found;await new Promise(r=>setTimeout(r,5));}throw Error('Expected recovery acknowledgement not observed');};
 const a=await connect();a.c.send(JSON.stringify({type:'session_attach',sessionId:'call',recoveryVersion:1,afterEventId:0}));await waitFor(a.messages,x=>x.type==='recovery_attached');
 const pcm={type:'utterance',sessionId:'call',utteranceId:'u',deliveryId:'delivery',chunkIndex:0,audio:Buffer.alloc(320).toString('base64'),append:true};
 a.c.send(JSON.stringify(pcm));await waitFor(a.messages,x=>x.type==='delivery_ack');a.c.terminate();await once(a.c,'close');
 const b=await connect();b.c.send(JSON.stringify({type:'session_attach',sessionId:'call',recoveryVersion:1,afterEventId:0}));await waitFor(b.messages,x=>x.type==='recovery_attached');b.c.send(JSON.stringify(pcm));await waitFor(b.messages,x=>x.type==='delivery_ack');
 expect(store.recoveryList('voice.input','call')).toHaveLength(1);
 const reopened=new ConversationStore(path);expect(reopened.recoveryList('voice.input','call')).toHaveLength(1);reopened.close();
});

it('real SQLite and websocket server restart replays only unplayed original audio without regenerating a done answer',async()=>{
 const path=database();let store=new ConversationStore(path);const model=vi.mocked(openChatStream);const before=model.mock.calls.length;
 const memory={recall:async()=>({facts:[],preferences:[]}),queryMemory:async()=>({status:'empty'})};
 const waitFor=async(messages:any[],predicate:(x:any)=>boolean)=>{for(let i=0;i<200;i++){const found=messages.find(predicate);if(found)return found;await new Promise(r=>setTimeout(r,5));}throw Error('Expected voice checkpoint absent: '+JSON.stringify(messages));};
 async function serverInstance(){
  const server=createServer(),wss=attachVoiceServer({server,env:{SUMOER_TTS_PROVIDER:'doubao',DOUBAO_SPEECH_API_KEY:'test',DOUBAO_TTS_SPEAKER:'test'},getPersona:()=>'',memory:memory as any,store,dreams:{holdSession:()=>()=>{}} as any,explicitMemories:{enqueue:()=>{}} as any});
  server.listen(0,'127.0.0.1');await once(server,'listening');const client=new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/api/voice`),messages:any[]=[];client.on('message',raw=>messages.push(JSON.parse(String(raw))));await once(client,'open');
  return {client,messages,close:async()=>{client.terminate();for(const c of wss.clients)c.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));}};
 }
 let instance=await serverInstance();let closed=false;cleanup.push(async()=>{if(!closed)await instance.close();store.close();});
 instance.client.send(JSON.stringify({type:'session_attach',sessionId:'call',recoveryVersion:1,afterEventId:0}));await waitFor(instance.messages,x=>x.type==='recovery_attached');
 instance.client.send(JSON.stringify({type:'utterance',sessionId:'call',utteranceId:'utterance',deliveryId:'pcm',chunkIndex:0,chunkCount:1,finalize:true,audio:Buffer.alloc(320).toString('base64')}));
 const end=await waitFor(instance.messages,x=>x.type==='response_end'),responseId=end.responseId;
 const liveAudio=instance.messages.filter(x=>x.type==='audio');
 expect(liveAudio.map(x=>x.sequence)).toEqual([0,1]);
 expect(liveAudio.map(x=>x.serverAudioEpoch)).toEqual([expect.any(String),liveAudio[0].serverAudioEpoch]);
 for(const chunk of liveAudio){
  expect(chunk.serverSynthesisWaitMs).toEqual(expect.any(Number));
  expect(chunk.serverAudioReadyMs).toBeLessThanOrEqual(chunk.serverAudioSentMs);
 }
 expect(instance.messages.find(x=>x.type==='session_attached')?.playbackGapDiagnostics).toBe(true);
 const gap={event:'playback_gap',code:'buffer_empty',responseId,durationMs:250,gapStartedMonotonic:500,
   previousSequence:0,sequence:1,previousSegmentSequence:0,segmentSequence:1,clientReceiveAfterGapMs:-120};
 instance.client.send(JSON.stringify({type:'call_diagnostics',diagnostics:[gap]}));
 await vi.waitFor(()=>expect(readCallDiagnostics(store).find(x=>x.event==='playback_gap')).toMatchObject({
  durationMs:250,segmentSequence:1,stageHint:'device_playback',
 }));
 expect(store.recoveryList<any>('voice.input','call').some(x=>x.value.type==='call_diagnostics')).toBe(false);
 expect(store.listSessionTurns('call').find(x=>x.role==='assistant')?.playback?.incomplete).toBe(true);
 instance.client.send(JSON.stringify({type:'playback_progress',responseId,sequence:0,playedBytes:4800,deliveryId:'played-0'}));await waitFor(instance.messages,x=>x.type==='delivery_ack'&&x.deliveryId==='played-0');
 await instance.close();store.close();store=new ConversationStore(path);instance=await serverInstance();
 instance.client.send(JSON.stringify({type:'session_attach',sessionId:'call',recoveryVersion:1,afterEventId:end.eventId,playback:{responseId,sequence:0,playedBytes:4800}}));
 await waitFor(instance.messages,x=>x.type==='audio');
 expect(instance.messages.filter(x=>x.type==='audio').map(x=>x.sequence)).toEqual([1]);expect(model.mock.calls.length-before).toBe(1);
 expect(instance.messages.find(x=>x.type==='audio')).not.toHaveProperty('serverAudioSentMs');
 instance.client.send(JSON.stringify({type:'playback_complete',responseId,deliveryId:'complete'}));await waitFor(instance.messages,x=>x.type==='transcript'&&x.role==='assistant'&&x.final);
 expect(store.listSessionTurns('call')).toHaveLength(2);expect(store.listSessionTurns('call')[1].playback?.incomplete).toBe(false);
 await instance.close();closed=true;
});

it('reopens a running voice checkpoint, keeps its old prefix and synthesizes its missing tail before new continuation',async()=>{
 const path=database();let store=new ConversationStore(path);const pcm=Buffer.alloc(320),text='陪我聊聊天',prefix='第一句已经播完。',tail='第二句尚未合成。',partial=prefix+tail,responseId=voiceResponseId('call','u');
 const review=captureVoiceRecognition({rawText:text,pcm,sessionId:'call'}),message={type:'utterance',sessionId:'call',utteranceId:'u',audio:pcm.toString('base64'),provider:'auto',sleepMode:false,contextRounds:50,append:true,finalize:true};
 store.appendVoiceTurn('call',text,responseId,review);
 store.recoveryPut('voice.job',responseId,'call',{message,responseId,status:'running',attempt:1,partialText:partial,partialSegments:[{kind:'speech',text:partial}],synthesizedOffset:prefix.length,recognized:{text,review,requestStartedAt:Date.now(),asrCompletedAt:Date.now()}});
 store.recoveryPut('voice.chunk',responseId+':0','call',{responseId,sequence:0,segmentSequence:0,chunkSequence:0,text:prefix,bytes:4800,sourceOffsets:[...prefix].map((_,i)=>i)});
 store.recoveryPut('voice.event','call:000000000001','call',{type:'audio',eventId:1,responseId,sequence:0,audio:Buffer.alloc(4800).toString('base64')});
 store.recoveryPut('voice.playback',responseId,'call',{responseId,sequence:0,playedBytes:4800});store.close();store=new ConversationStore(path);
 vi.mocked(openChatStream).mockResolvedValueOnce({provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){yield '第三句继续。';})()});const synthesisBefore=vi.mocked(synthesizeSpeechStream).mock.calls.length;
 const server=createServer(),wss=attachVoiceServer({server,env:{SUMOER_TTS_PROVIDER:'doubao',DOUBAO_SPEECH_API_KEY:'test',DOUBAO_TTS_SPEAKER:'test'},getPersona:()=>'',memory:{recall:async()=>({facts:[],preferences:[]}),queryMemory:async()=>({status:'empty'})} as any,store,dreams:{holdSession:()=>()=>{}} as any,explicitMemories:{enqueue:()=>{}} as any});
 server.listen(0,'127.0.0.1');await once(server,'listening');const client=new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/api/voice`),messages:any[]=[];client.on('message',raw=>messages.push(JSON.parse(String(raw))));await once(client,'open');
 cleanup.push(async()=>{client.terminate();for(const c of wss.clients)c.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));store.close();});
 client.send(JSON.stringify({type:'session_attach',sessionId:'call',recoveryVersion:1,afterEventId:1,playback:{responseId,sequence:0,playedBytes:4800}}));
 await vi.waitFor(()=>expect(messages.some(x=>x.type==='response_end')).toBe(true));
 expect(messages.filter(x=>x.type==='audio').map(x=>x.sequence)).toEqual([1,2]);
 expect(vi.mocked(synthesizeSpeechStream).mock.calls.slice(synthesisBefore).map(x=>x[0].text)).toEqual([tail,'第三句继续。']);
 expect(store.listSessionTurns('call').map(x=>x.content)).toEqual([text,partial+'第三句继续。']);
 expect(store.recoveryGet<any>('voice.job',responseId)?.attempt).toBe(2);
});

it('reapplies an acknowledged pending playback completion on server startup exactly once',async()=>{
 const path=database();let store=new ConversationStore(path);const responseId=voiceResponseId('call','u'),text='原话',answer='已经生成的回答。',message={type:'utterance',sessionId:'call',utteranceId:'u',audio:'AAA=',provider:'auto',sleepMode:false,contextRounds:50};
 store.appendTurn('call','user',text,undefined,undefined,responseId);store.appendTurn('call','assistant',answer,undefined,{interrupted:false,incomplete:true,spokenPrefix:''},responseId);
 store.recoveryPut('voice.job',responseId,'call',{message,responseId,status:'done',attempt:1,partialText:answer,partialSegments:[{kind:'speech',text:answer}],recognized:{text}});
 const complete={type:'playback_complete',responseId,deliveryId:'complete'};store.recoveryPut('voice.input','call:complete','call',complete,true);store.recoveryPut('voice.inbox','call:complete','call',{message:complete,status:'pending',attempts:0});store.close();store=new ConversationStore(path);
 const ensure=vi.fn(async()=>({status:'empty',written:0,existing:0,rejected:0,failed:0,cardIds:[],reasons:[]})),server=createServer(),wss=attachVoiceServer({server,env:{},getPersona:()=>'',memory:{ensureTurnMemory:ensure} as any,store,dreams:{holdSession:()=>()=>{}} as any,explicitMemories:{} as any});
 cleanup.push(async()=>{for(const c of wss.clients)c.terminate();await new Promise<void>(r=>wss.close(()=>r()));store.close();});
 await vi.waitFor(()=>expect(store.listSessionTurns('call')[1].playback?.incomplete).toBe(false));
 expect(ensure).toHaveBeenCalledTimes(1);expect(store.recoveryGet<any>('voice.inbox','call:complete')?.status).toBe('applied');
});

async function reliableHarness(){
 const store=new ConversationStore(database()),server=createServer(),wss=attachVoiceServer({server,env:{SUMOER_TTS_PROVIDER:'doubao',DOUBAO_SPEECH_API_KEY:'test',DOUBAO_TTS_SPEAKER:'test'},getPersona:()=>'',memory:{recall:async()=>({facts:[],preferences:[]}),queryMemory:async()=>({status:'empty'})} as any,store,dreams:{holdSession:()=>()=>{}} as any,explicitMemories:{enqueue:()=>{}} as any});
 server.listen(0,'127.0.0.1');await once(server,'listening');const client=new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/api/voice`),messages:any[]=[];client.on('message',raw=>messages.push(JSON.parse(String(raw))));await once(client,'open');
 cleanup.push(async()=>{client.terminate();for(const c of wss.clients)c.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));store.close();});
 client.send(JSON.stringify({type:'session_attach',sessionId:'call',recoveryVersion:1,afterEventId:0}));await vi.waitFor(()=>expect(messages.some(x=>x.type==='recovery_attached')).toBe(true));
 return {client,messages,store,sendUtterance:()=>client.send(JSON.stringify({type:'utterance',sessionId:'call',utteranceId:'u',deliveryId:'pcm',chunkIndex:0,chunkCount:1,finalize:true,audio:Buffer.alloc(320).toString('base64')}))};
}
it('automatically retries an ASR disconnect under the same utterance without asking the device to resend',async()=>{
 const before=vi.mocked(transcribePcm).mock.calls.length;vi.mocked(transcribePcm).mockRejectedValueOnce(new Error('ASR socket disconnected'));
 const h=await reliableHarness();h.sendUtterance();await vi.waitFor(()=>expect(h.messages.some(x=>x.type==='response_end')).toBe(true),{timeout:2000});
 expect(vi.mocked(transcribePcm).mock.calls.length-before).toBe(2);expect(h.messages.filter(x=>x.type==='error')).toEqual([]);expect(h.store.listSessionTurns('call').filter(x=>x.role==='user')).toHaveLength(1);expect(h.store.recoveryGet<any>('voice.job',voiceResponseId('call','u')).attempt).toBe(2);
});
it('limits automatic upstream failures to three attempts and retains one original',async()=>{
 const before=vi.mocked(openChatStream).mock.calls.length;
 for(let i=0;i<3;i++)vi.mocked(openChatStream).mockRejectedValueOnce(new Error('upstream 503 temporarily unavailable'));
 const h=await reliableHarness();h.sendUtterance();await vi.waitFor(()=>expect(h.messages.some(x=>x.type==='error')).toBe(true),{timeout:3000});await new Promise(r=>setTimeout(r,400));
 expect(vi.mocked(openChatStream).mock.calls.length-before).toBe(3);expect(h.store.listSessionTurns('call').filter(x=>x.role==='user')).toHaveLength(1);expect(h.store.recoveryGet<any>('voice.job',voiceResponseId('call','u')).status).toBe('failed');
});
it('does not regenerate a reliable greeting when its delivery acknowledgement is lost',async()=>{
 const h=await reliableHarness(),before=vi.mocked(openChatStream).mock.calls.length,message={type:'greeting',sessionId:'call',deliveryId:'greeting-once'};
 h.client.send(JSON.stringify(message));await vi.waitFor(()=>expect(h.messages.some(x=>x.type==='response_end')).toBe(true));const audio=h.messages.filter(x=>x.type==='audio').length;
 h.client.send(JSON.stringify(message));await new Promise(r=>setTimeout(r,100));expect(vi.mocked(openChatStream).mock.calls.length-before).toBe(1);expect(h.messages.filter(x=>x.type==='audio')).toHaveLength(audio);
 expect(h.store.recoveryGet<any>('voice.job',voiceResponseId('call','greeting:greeting-once')).status).toBe('done');
});
it('gives the greeting generator and editor dated user sources without treating an old sleep plan as current state',async()=>{
 const h=await reliableHarness();
 h.store.appendTurn('old-call','user','我待会儿准备睡觉。');
 const original=h.store.listSessionTurns('old-call')[0];
 h.store.appendTurn('old-call','assistant','用户睡醒了。');
 const before=vi.mocked(openChatStream).mock.calls.length;
 h.client.send(JSON.stringify({type:'greeting',sessionId:'call',deliveryId:'dated-greeting',contextRounds:50}));
 await vi.waitFor(()=>expect(vi.mocked(openChatStream).mock.calls.length).toBe(before+1));
 await vi.waitFor(()=>expect(h.messages.some(message=>message.type==='response_end')).toBe(true));
 const input=vi.mocked(openChatStream).mock.calls[before][0];
 expect(input.agent?.greeting).toBe(true);expect(input.history).toHaveLength(1);
 const source=JSON.parse(input.history![0].content);
 expect(source).toEqual({kind:'historical_user_statement',text:'我待会儿准备睡觉。',createdAt:original.createdAt,currentState:'unknown'});
 expect(input.history![0].role).toBe('user');
 expect(h.store.listSessionTurns('old-call').map(turn=>turn.content)).toEqual(['我待会儿准备睡觉。','用户睡醒了。']);
});
it('persistent interruption cancels a scheduled upstream retry before it can revive',async()=>{
 const before=vi.mocked(openChatStream).mock.calls.length;vi.mocked(openChatStream).mockRejectedValueOnce(new Error('upstream 503 temporarily unavailable'));
 const h=await reliableHarness();h.sendUtterance();const responseId=voiceResponseId('call','u');await vi.waitFor(()=>expect(vi.mocked(openChatStream).mock.calls.length-before).toBe(1));
 h.client.send(JSON.stringify({type:'interrupt',responseId,deliveryId:'cancel-retry'}));await vi.waitFor(()=>expect(h.messages.some(x=>x.type==='delivery_ack'&&x.deliveryId==='cancel-retry')).toBe(true));await new Promise(r=>setTimeout(r,650));
 expect(vi.mocked(openChatStream).mock.calls.length-before).toBe(1);expect(h.store.recoveryGet<any>('voice.job',responseId).status).toBe('cancelled');expect(h.messages.filter(x=>x.type==='audio')).toEqual([]);
});
it('archives confirmed originals and played output so twenty real SQLite rounds fit a small recovery quota and old deliveries stay idempotent',async()=>{
 const old=process.env.SUMOER_RECOVERY_MAX_BYTES;process.env.SUMOER_RECOVERY_MAX_BYTES=String(256*1024);
 try{
  const h=await reliableHarness();let first:any;
  for(let round=0;round<20;round++){
   const id='u-'+round,responseId=voiceResponseId('call',id),packet={type:'utterance',sessionId:'call',utteranceId:id,deliveryId:'pcm-'+round,chunkIndex:0,chunkCount:1,finalize:true,audio:Buffer.alloc(16000,round).toString('base64')};first??=packet;
   h.client.send(JSON.stringify(packet));await vi.waitFor(()=>expect(h.messages.some(x=>x.type==='response_end'&&x.responseId===responseId)).toBe(true),{timeout:1500});
   h.client.send(JSON.stringify({type:'playback_complete',responseId,deliveryId:'complete-'+round}));await vi.waitFor(()=>expect(h.store.recoveryGet('voice.completed',responseId)).toBeDefined());
   expect(h.store.recoveryGet<any>('voice.job',responseId).message.audio).toBeUndefined();expect(h.store.recoveryGet<any>('voice.job',responseId).recognized.review).toBeUndefined();expect(h.store.recoveryGet('voice.input','call:pcm-'+round)).toBeUndefined();
  }
  const calls=vi.mocked(openChatStream).mock.calls.length,acks=h.messages.filter(x=>x.type==='delivery_ack'&&x.deliveryId===first.deliveryId).length;
  h.client.send(JSON.stringify(first));await vi.waitFor(()=>expect(h.messages.filter(x=>x.type==='delivery_ack'&&x.deliveryId===first.deliveryId)).toHaveLength(acks+1));
  expect(vi.mocked(openChatStream).mock.calls.length).toBe(calls);expect(h.store.listSessionTurns('call')).toHaveLength(40);
  const check=new DatabaseSync(h.store.memoryBackupPath(),{readOnly:true});expect(Number(check.prepare('SELECT bytes FROM conversation_recovery_usage WHERE id=1').get()!.bytes)).toBeLessThan(256*1024);check.close();
  const reopened=new ConversationStore(h.store.memoryBackupPath());expect(reopened.recoveryGet<any>('voice.receipt','call:pcm-0').archived).toBe(true);expect(reopened.recoveryVoiceSource('call',voiceResponseId('call','u-0'))?.text).toBe('陪我聊聊天');reopened.close();
 }finally{if(old===undefined)delete process.env.SUMOER_RECOVERY_MAX_BYTES;else process.env.SUMOER_RECOVERY_MAX_BYTES=old;}
},15_000);
