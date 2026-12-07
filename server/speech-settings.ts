import {createHash, randomUUID} from 'node:crypto';
import type {Express, Response} from 'express';
import {resolveTtsConfig, ttsProviders, type TtsProviderId} from '../shared/tts/index.js';

type StateStore = {getState(key:string):string|undefined;setState(key:string,value:string):void};
type Saved = {schemaVersion:1;revision:string;provider:TtsProviderId;speakers:Record<TtsProviderId,string>};
const KEY='sumoer.speech-settings.v1';
const ids=Object.keys(ttsProviders) as TtsProviderId[];
const labels:Record<TtsProviderId,string>={doubao:'字节/豆包',cosyvoice:'阿里CosyVoice',breeze:'Breeze'};
const presets:Record<TtsProviderId,Array<{id:string;name:string}>>={
 doubao:[{id:'zh_female_vv_uranus_bigtts',name:'VV'},{id:'zh_female_xiaohe_uranus_bigtts',name:'小何'}],
 cosyvoice:[{id:'longfeifei_v3',name:'龙菲菲'}],breeze:[],
};
const isProvider=(value:unknown):value is TtsProviderId=>typeof value==='string'&&Object.hasOwn(ttsProviders,value);
const isSpeaker=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/u.test(value);
const isObject=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);

/** One shared durable selection; credentials, models and endpoints remain server-owned. */
export class SpeechSettings {
 private readonly original:NodeJS.ProcessEnv;
 private readonly initialRevision:string;
 constructor(private readonly store:StateStore,private readonly env:NodeJS.ProcessEnv,private readonly activeCalls:()=>number=()=>0){
  this.original={...env};
  this.initialRevision=createHash('sha256').update(JSON.stringify({provider:resolveTtsConfig(this.original).provider,speakers:this.originalSpeakers()})).digest('hex');
  const saved=this.load();if(saved)this.apply(saved);
 }
 private originalSpeakers():Record<TtsProviderId,string>{
  return Object.fromEntries(ids.map(id=>[id,resolveTtsConfig({...this.original,SUMOER_TTS_PROVIDER:id}).speaker])) as Record<TtsProviderId,string>;
 }
 private load():Saved|undefined{
  let raw:string|undefined;try{raw=this.store.getState(KEY);}catch{throw Error('speech_settings_storage_unavailable');}
  if(raw===undefined)return undefined;
  try{
   const value:unknown=JSON.parse(raw);
   if(!isObject(value)||value.schemaVersion!==1||!isProvider(value.provider)||typeof value.revision!=='string'||!value.revision||!isObject(value.speakers)||Object.keys(value.speakers).length!==ids.length||!ids.every(id=>{const speaker=(value.speakers as Record<string,unknown>)[id];return isSpeaker(speaker)||(id==='breeze'&&speaker===''&&value.provider!=='breeze');})||Object.keys(value).some(key=>!['schemaVersion','revision','provider','speakers'].includes(key)))throw Error();
   return value as Saved;
  }catch{throw Error('speech_settings_state_invalid');}
 }
 private apply(saved:Saved):void{
  this.env.SUMOER_TTS_PROVIDER=saved.provider;
  const originals=this.originalSpeakers();
  for(const id of ids){
   const key=ttsProviders[id].speakerEnv;
   if(saved.speakers[id]!==originals[id])this.env[key]=saved.speakers[id];
   else if(this.original[key]===undefined)delete this.env[key];
   else this.env[key]=this.original[key];
  }
 }
 read(){
  const saved=this.load();if(saved)this.apply(saved);
  const speakers=saved?.speakers??this.originalSpeakers();
  const current=resolveTtsConfig(saved?this.env:this.original);
  return {schemaVersion:1 as const,revision:saved?.revision??this.initialRevision,provider:current.provider,speaker:current.speaker,model:current.model,activeCalls:this.activeCalls(),providers:ids.map(id=>{
   const config=resolveTtsConfig({...this.original,SUMOER_TTS_PROVIDER:id,[ttsProviders[id].speakerEnv]:speakers[id]});const voices=presets[id].map(voice=>({...voice}));
   if(speakers[id]&&!voices.some(voice=>voice.id===speakers[id]))voices.push({id:speakers[id],name:speakers[id]});
   return {id,label:labels[id],configured:config.configured,model:config.model,speaker:speakers[id],voices};
  })};
 }
 update(input:unknown){
  if(!isObject(input)||Object.keys(input).length!==3||Object.keys(input).some(key=>!['revision','provider','speaker'].includes(key))||typeof input.revision!=='string'||!input.revision||!isProvider(input.provider)||!isSpeaker(input.speaker))throw Error('speech_settings_input_invalid');
  const current=this.read();
  if(input.revision!==current.revision)throw Error('speech_settings_revision_conflict');
  if(current.activeCalls>0)throw Error('speech_settings_active_calls');
  const provider=ttsProviders[input.provider];
  if(!resolveTtsConfig({...this.original,SUMOER_TTS_PROVIDER:input.provider,[provider.speakerEnv]:input.speaker}).configured)throw Error('speech_settings_unconfigured');
  const speakers=Object.fromEntries(current.providers.map(provider=>[provider.id,provider.speaker])) as Record<TtsProviderId,string>;
  speakers[input.provider]=input.speaker;
  const saved:Saved={schemaVersion:1,revision:randomUUID(),provider:input.provider,speakers};
  // Synchronous validation + write + apply prevents requests interleaving in this server.
  try{this.store.setState(KEY,JSON.stringify(saved));}catch{throw Error('speech_settings_storage_unavailable');}
  this.apply(saved);return this.read();
 }
}

export function installSpeechSettingsRoutes(app:Express,settings:SpeechSettings):void{
 const fail=(response:Response,error:unknown)=>{
  const code=error instanceof Error?error.message:'';
  const known:Record<string,{status:number;message:string}>={
   speech_settings_input_invalid:{status:400,message:'请选择有效的语音提供方和音色ID'},
   speech_settings_revision_conflict:{status:409,message:'语音设置已更新，请刷新后再保存'},
   speech_settings_active_calls:{status:409,message:'请结束当前通话后再切换语音'},
   speech_settings_unconfigured:{status:503,message:'该语音提供方尚未配置凭据'},
   speech_settings_state_invalid:{status:503,message:'已保存语音设置无效，原记录已保留'},
   speech_settings_storage_unavailable:{status:503,message:'语音设置暂时无法读写'},
  };
  const detail=Object.hasOwn(known,code)?known[code]:known.speech_settings_storage_unavailable;
  response.status(detail.status).json({error:detail.message,errorCode:Object.hasOwn(known,code)?code:'speech_settings_storage_unavailable'});
 };
 app.get('/api/speech-settings',(_request,response)=>{response.setHeader('Cache-Control','no-store');try{response.json(settings.read());}catch(error){fail(response,error);}});
 app.put('/api/speech-settings',(request,response)=>{response.setHeader('Cache-Control','no-store');try{response.json(settings.update(request.body));}catch(error){fail(response,error);}});
}
