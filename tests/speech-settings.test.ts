import {afterEach, describe, expect, it, vi} from 'vitest';
import express from 'express';
import {createServer, type Server} from 'node:http';
import {SpeechSettings, installSpeechSettingsRoutes} from '../server/speech-settings.js';
import {createAccessPolicy, installAccess} from '../server/access.js';
vi.mock('../server/ark-speech.js',()=>({synthesizeSpeechStream:vi.fn(async function*(){yield Buffer.from([1]);})}));
vi.mock('../server/cosyvoice-speech.js',()=>({synthesizeCosyVoiceSpeechStream:vi.fn(async function*(){yield Buffer.from([2]);})}));
vi.mock('../server/breeze-speech.js',()=>({synthesizeBreezeSpeechStream:vi.fn(async function*(){yield Buffer.from([3]);})}));
import {synthesizeConfiguredSpeech} from '../server/speech-synthesis.js';
import {synthesizeSpeechStream} from '../server/ark-speech.js';
import {synthesizeCosyVoiceSpeechStream} from '../server/cosyvoice-speech.js';
import {synthesizeBreezeSpeechStream} from '../server/breeze-speech.js';
const KEY='sumoer.speech-settings.v1';
function fixture(overrides:NodeJS.ProcessEnv={}) {
 const values=new Map<string,string>([['sumoer.owner-prompt.v1','locked-owner-original'],['other','original']]);
 const adapter={getState:(key:string)=>values.get(key),setState:vi.fn((key:string,value:string)=>{values.set(key,value)})};
 const original={SUMOER_TTS_PROVIDER:'doubao',DOUBAO_TTS_SPEAKER:'zh_female_vv_uranus_bigtts',ARK_API_KEY:'secret-byte',DASHSCOPE_API_KEY:'secret-ali',BREEZE_API_KEY:'secret-breeze',ASR_MODEL:'original',...overrides};
 const env:NodeJS.ProcessEnv={...original};let calls=0;
 const settings=new SpeechSettings(adapter,env,()=>calls);
 return {values,adapter,env,settings,setCalls:(n:number)=>{calls=n},reopen:()=>new SpeechSettings(adapter,{...original},()=>calls)};
}
afterEach(()=>vi.clearAllMocks());
describe('shared speech settings',()=>{
 it('preserves current VV and safe provider catalogue without initial writes',()=>{
  const f=fixture();const state=f.settings.read();expect(state).toMatchObject({schemaVersion:1,provider:'doubao',speaker:'zh_female_vv_uranus_bigtts',activeCalls:0});
  expect(state.providers.map(p=>[p.id,p.configured])).toEqual([['doubao',true],['cosyvoice',true],['breeze',false]]);
  expect(state.providers[0].voices.map(v=>v.name)).toContain('VV');expect(JSON.stringify(state)).not.toMatch(/secret-|API_KEY|https?:/);expect(f.adapter.setState).not.toHaveBeenCalled();
 });
 it('saves shared settings, restores across restart, and preserves other state/env',()=>{
  const f=fixture();const state=f.settings.update({revision:f.settings.read().revision,provider:'cosyvoice',speaker:'Exact.Voice-ID_1:Ab'});
  expect(f.settings.read()).toEqual(state);expect(f.reopen().read()).toEqual(state);expect(f.env.SUMOER_TTS_PROVIDER).toBe('cosyvoice');expect(f.env.COSYVOICE_TTS_VOICE).toBe('Exact.Voice-ID_1:Ab');
  expect(f.env.DOUBAO_TTS_SPEAKER).toBe('zh_female_vv_uranus_bigtts');expect(f.env.ASR_MODEL).toBe('original');expect(f.env.BREEZE_TTS_VOICE_ID).toBeUndefined();expect(f.values.get('sumoer.owner-prompt.v1')).toBe('locked-owner-original');expect(f.values.get('other')).toBe('original');
  expect(f.adapter.setState.mock.calls.every(([key])=>key===KEY)).toBe(true);
  expect(state.providers.find(p=>p.id==='cosyvoice')!.voices).toContainEqual({id:'Exact.Voice-ID_1:Ab',name:'Exact.Voice-ID_1:Ab'});
 });
 it('checks CAS across two clients including ABA',()=>{
  const f=fixture();const peer=f.reopen();const first=f.settings.read();const second=f.settings.update({revision:first.revision,provider:'breeze',speaker:'Breeze_A'});
  expect(()=>peer.update({revision:first.revision,provider:'doubao',speaker:'VV'})).toThrow('speech_settings_revision_conflict');
  const third=peer.update({revision:second.revision,provider:'doubao',speaker:first.speaker});expect(third.revision).not.toBe(first.revision);expect(f.settings.read()).toEqual(third);
 });
 it('rejects active calls and unconfigured providers without writes',()=>{
  const f=fixture({DASHSCOPE_API_KEY:undefined});const revision=f.settings.read().revision;
  expect(()=>f.settings.update({revision,provider:'cosyvoice',speaker:'longfeifei_v3'})).toThrow('speech_settings_unconfigured');
  f.setCalls(1);expect(()=>f.settings.update({revision,provider:'breeze',speaker:'B'})).toThrow('speech_settings_active_calls');expect(f.adapter.setState).not.toHaveBeenCalled();
 });
 it('rejects invalid inputs, unknown fields and prototype provider names',()=>{
  const f=fixture();for(const provider of ['__proto__','constructor','toString','no'])expect(()=>f.settings.update({revision:f.settings.read().revision,provider,speaker:'A'})).toThrow('speech_settings_input_invalid');
  for(const speaker of ['','a b','汉字','x'.repeat(201),'A/B','A\n','A\r\n','_leading','-leading','.leading',':leading'])expect(()=>f.settings.update({revision:f.settings.read().revision,provider:'doubao',speaker})).toThrow('speech_settings_input_invalid');
  expect(()=>f.settings.update({revision:f.settings.read().revision,provider:'doubao',speaker:'A',model:'hijack'})).toThrow('speech_settings_input_invalid');expect(f.adapter.setState).not.toHaveBeenCalled();
 });
 it('fails closed retaining corrupt records and masks storage failures',()=>{
  const f=fixture();f.values.set(KEY,'broken evidence');expect(()=>f.reopen()).toThrow('speech_settings_state_invalid');expect(()=>f.settings.read()).toThrow('speech_settings_state_invalid');expect(f.values.get(KEY)).toBe('broken evidence');
  f.values.delete(KEY);f.adapter.setState.mockImplementation(()=>{throw Error('secret-byte https://private')});const before={...f.env};expect(()=>f.settings.update({revision:f.settings.read().revision,provider:'breeze',speaker:'A'})).toThrow(/^speech_settings_storage_unavailable$/);expect(f.env).toEqual(before);
 });
 it('uses each real synthesis dispatcher with exact saved IDs',async()=>{
  const f=fixture();const adapters=[synthesizeSpeechStream,synthesizeCosyVoiceSpeechStream,synthesizeBreezeSpeechStream];
  for(const [index,provider] of ['doubao','cosyvoice','breeze'].entries()){
   const speaker='Exact-ID_1.Ab:C';f.settings.update({revision:f.settings.read().revision,provider,speaker});for await(const _chunk of synthesizeConfiguredSpeech({env:f.env,text:'测试'})){}
   expect(adapters[index]).toHaveBeenCalledWith(expect.objectContaining({[index===0?'speaker':index===1?'voice':'voiceId']:speaker}));
  }
 });
});
it('API applies global access and returns status-specific safe errors',async()=>{
 const f=fixture({BREEZE_API_KEY:undefined});const app=express();app.use(express.json());const token='test-access-token-'.repeat(3);const access=createAccessPolicy(token,0,{});installAccess(app,access,token);installSpeechSettingsRoutes(app,f.settings);
 const server:Server=createServer(app);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const port=(server.address() as {port:number}).port;access.bindPort(port);const url=`http://127.0.0.1:${port}/api/speech-settings`;
 try{
  expect((await fetch(url)).status).toBe(401);expect((await fetch(url,{method:'PUT',headers:{'Content-Type':'application/json'},body:'{}'})).status).toBe(401);
  const headers={'X-Sumoer-Access':token,'Content-Type':'application/json'};const snapshot=await(await fetch(url,{headers})).json();expect(snapshot.provider).toBe('doubao');
  for(const [body,status] of [[{revision:snapshot.revision,provider:'breeze',speaker:'A'},503],[{revision:'old',provider:'doubao',speaker:'A'},409],[{revision:snapshot.revision,provider:'constructor',speaker:'A'},400]] as const){const result=await fetch(url,{method:'PUT',headers,body:JSON.stringify(body)});expect(result.status).toBe(status);expect(await result.json()).toMatchObject({error:expect.any(String),errorCode:expect.any(String)});}
  const saved=await fetch(url,{method:'PUT',headers,body:JSON.stringify({revision:snapshot.revision,provider:'cosyvoice',speaker:'Custom_X'})});expect(saved.status).toBe(200);expect(await(await fetch(url,{headers})).json()).toEqual(await saved.json());
  f.setCalls(2);expect((await fetch(url,{method:'PUT',headers,body:JSON.stringify({revision:f.settings.read().revision,provider:'doubao',speaker:'VV'})})).status).toBe(409);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
