/** Live synthetic acceptance. Only an ephemeral loopback service and database are written. */
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import dotenv from 'dotenv';
import WebSocket from 'ws';
import {resolvePrivateEnvPath} from '../shared/credentials.js';
import {resolveSpeechRuntimeConfig} from '../shared/config.js';
import {resolveTtsConfig} from '../shared/tts/index.js';
import {synthesizeConfiguredSpeech} from '../server/speech-synthesis.js';
import {floatToPcm16,pcm16BytesToFloat32,resampleLinear} from '../src/lib/audio.js';
import {ConversationStore} from '../server/store.js';
import {CompanionGrowth} from '../server/growth/service.js';

const configured={...process.env,...dotenv.parse(readFileSync(resolvePrivateEnvPath(process.env),'utf8'))};
// Explicit probe-only provider selection; never persists to the user's configuration.
if(process.argv[2]) configured.SUMOER_TTS_PROVIDER=process.argv[2];
const speech=resolveSpeechRuntimeConfig(configured),tts=resolveTtsConfig(configured);
assert.ok(configured.DEEPSEEK_API_KEY && speech.configured,'缺少真实模型或语音配置');
// Deliberate allowlist: never inherit production paths, persona, stores, sync, or owner credentials.
const env:NodeJS.ProcessEnv={};
for(const key of ['PATH','Path','SystemRoot','WINDIR','TEMP','TMP','COMSPEC']) if(process.env[key])env[key]=process.env[key];
for(const key of ['DEEPSEEK_API_KEY','DEEPSEEK_BASE_URL','DEEPSEEK_MODEL','SUMOER_TTS_PROVIDER',
  speech.keySource,tts.keySource,tts.urlEnv,
  'DOUBAO_ASR_RESOURCE_ID','DOUBAO_ASR_URL','DOUBAO_TTS_RESOURCE_ID','DOUBAO_TTS_SPEAKER',
  'BREEZE_TTS_MODEL','BREEZE_TTS_VOICE_ID','COSYVOICE_TTS_MODEL','COSYVOICE_TTS_VOICE']) {
  if(key && configured[key])env[key]=configured[key];
}
const root=mkdtempSync(join(tmpdir(),'sumoer-growth-transports-'));
const data=join(root,'data'),database=join(data,'conversations.db');
mkdirSync(join(root,'config','persona'),{recursive:true});mkdirSync(data,{recursive:true});
mkdirSync(join(root,'config','memory'),{recursive:true});writeFileSync(join(root,'config','memory','initial-memory.txt'),'');
const persona='你是语音陪伴助手，性情温和，愿意坦诚表达自己的看法。回答简短，一两句话。';
writeFileSync(join(root,'config','persona','sumoer.md'),persona);
Object.assign(env,{SUMOER_APP_ROOT:root,SUMOER_DATA_DIR:data,SUMOER_ENV_PATH:join(root,'empty.env'),
 SUMOER_RUNTIME_MODE:'server',SUMOER_LISTEN_HOST:'127.0.0.1',SUMOER_LAN_ENABLED:'0',SUMOER_PORT:'0',
 SUMOER_ACCESS_TOKEN:randomUUID(),SUMOER_MEM0_HISTORY:join(root,'mem0-history.db'),SUMOER_MEM0_VECTORS:join(root,'vectors'),
 SUMOER_DIAGNOSTICS_DIR:join(root,'diagnostics'),SUMOER_USER_DATA_ROOT:root});
let child:ChildProcess|undefined,base='';
const request=async(path:string,body?:unknown)=>{
 const r=await fetch(base+path,{method:body?'POST':'GET',headers:{'X-Sumoer-Access':env.SUMOER_ACCESS_TOKEN!,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(100_000)});
 const json=await r.json();assert.ok(r.ok,`${path}: HTTP ${r.status} ${JSON.stringify(json)}`);return json as any;
};
async function start(){
 child=spawn(process.execPath,['--import','tsx',resolve('server/index.ts')],{cwd:process.cwd(),env,windowsHide:true,stdio:['ignore','pipe','pipe']});
 base=await new Promise<string>((yes,no)=>{const timer=setTimeout(()=>no(Error('isolated server startup timeout')),20_000);let output='';
 child!.stdout!.on('data',(chunk)=>{output+=chunk.toString();const found=output.match(/http:\/\/127\.0\.0\.1:(\d+)/);if(found){clearTimeout(timer);yes(found[0]);}});
 child!.once('exit',code=>{clearTimeout(timer);no(Error(`isolated server exited ${code}`));});});
 const health=await request('/api/health');assert.equal(health.ok,true);return health;
}
async function stop(){if(child&&child.exitCode===null){const done=once(child,'exit');child.kill();await done;}child=undefined;}
const question='助手，你自己目前最喜欢什么颜色的墨水？请只回答颜色和一句原因。';
try{
 const store=new ConversationStore(database),growth=new CompanionGrowth(store,()=>persona,env);
 try{
  store.appendTurn('synthetic-seed','user','我喜欢蓝色墨水。你自己呢？',undefined,undefined,'seed-1');
  store.appendTurn('synthetic-seed','assistant','我自己喜欢青绿色墨水，因为它像雨后的竹叶。',undefined,undefined,'seed-1');
  await growth.resume();const old=store.growth.list().find(row=>/青绿/.test(row.content));assert.ok(old,'first live assessment missing');
  store.appendTurn('synthetic-change','user','我仍喜欢蓝色。你上次喜欢青绿，现在呢？',undefined,undefined,'seed-2');
  store.appendTurn('synthetic-change','assistant','我改主意了。以前我喜欢青绿色，现在我更喜欢琥珀色墨水，因为暖色在米白纸上看着更柔和。',undefined,undefined,'seed-2');
  await growth.resume();assert.ok(store.growth.list().some(row=>row.supersedes===old.id&&/琥珀/.test(row.content)),'live reversal missing');
 }finally{growth.dispose();store.close();}
 const first=await start();const standing1=await request('/api/growth/standing');assert.match(JSON.stringify(standing1),/琥珀/);
 const normal=await request('/api/chat',{sessionId:'synthetic-http',text:question,provider:'deepseek',sleepMode:false});
 assert.match(normal.text,/琥珀/);console.log(JSON.stringify({stage:'http',answer:normal.text,standing:standing1}));
 await stop();const second=await start();assert.equal(first.instance.dataIdentity,second.instance.dataIdentity);
 const standing2=await request('/api/growth/standing');assert.match(JSON.stringify(standing2),/琥珀/);
 const history=await request('/api/history');assert.ok(history.turns.some((turn:any)=>turn.sessionId==='synthetic-http'&&/琥珀/.test(turn.content)),'HTTP history missing after restart');
 const chunks:Buffer[]=[];for await(const chunk of synthesizeConfiguredSpeech({env,text:question,signal:AbortSignal.timeout(45_000)}))chunks.push(chunk);
 const pcm=floatToPcm16(resampleLinear(pcm16BytesToFloat32(Buffer.concat(chunks)),24_000,16_000));
 const audio=Buffer.from(pcm.buffer,pcm.byteOffset,pcm.byteLength).toString('base64');
 const result=await new Promise<{user:string;assistant:string;audioChunks:number}>((yes,no)=>{
  const socket=new WebSocket(base.replace('http:','ws:')+'/api/voice',{headers:{'X-Sumoer-Access':env.SUMOER_ACCESS_TOKEN!}});
  let user='',assistant='',responseId='',audioChunks=0,completion=false,settled=false;
  const finish=(error?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);socket.terminate();error?no(error):yes({user,assistant,audioChunks});};
  const timer=setTimeout(()=>finish(Error('voice timeout')),110_000);
  socket.once('open',()=>socket.send(JSON.stringify({type:'utterance',audio,sessionId:'synthetic-voice',provider:'deepseek',sleepMode:false,contextRounds:50,endedAt:Date.now()})));
  socket.on('message',raw=>{try{const msg=JSON.parse(raw.toString());if(msg.type==='error')throw Error(msg.message);
   if(msg.type==='transcript'&&msg.role==='user'&&msg.final){user=msg.text;responseId=msg.responseId;}
   if(msg.type==='audio'){assert.equal(msg.responseId,responseId);assert.ok(Buffer.from(msg.audio,'base64').length);audioChunks++;}
   if(msg.type==='response_end'){assert.ok(user&&audioChunks);completion=true;socket.send(JSON.stringify({type:'playback_complete',responseId}));}
   if(msg.type==='transcript'&&msg.role==='assistant'&&msg.final){assistant=msg.text;assert.ok(completion);assert.match(assistant,/琥珀/);finish();}
  }catch(error){finish(error as Error);}});socket.once('error',finish);socket.once('close',()=>{if(!settled)finish(Error('voice closed before receipt'));});
 });
 const finalHistory=await request('/api/history');assert.ok(finalHistory.turns.some((turn:any)=>turn.sessionId==='synthetic-voice'&&/琥珀/.test(turn.content)));
 console.log(JSON.stringify({stage:'complete',restart:true,sharedGrowth:true,ttsProvider:tts.provider,voice:result,physicalPlayback:'Not Run; programmatic playback_complete only',transport:'loopback HTTP + WebSocket; upstream real speech WSS'}));
}finally{await stop();rmSync(root,{recursive:true,force:true});}
