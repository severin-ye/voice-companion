import {createHash,randomUUID} from 'node:crypto';
import type {Express,Response} from 'express';
import {PROMPT_DEFINITIONS,type PromptDefinition} from '../shared/prompt-catalog.js';
import {renderPromptTemplate} from '../shared/prompt-runtime.js';
import type {OwnerPromptSnapshot} from './owner-prompt.js';

export const PROMPT_SETTINGS_KEY='sumoer.prompt-settings.v1';
type History={revision:string;text:string;updatedAt:string;action:'default'|'save'|'restore'};
type SavedEntry={text:string;history:History[]};
type Saved={schemaVersion:1;revision:string;entries:Record<string,SavedEntry>};
type StateStore={getState(key:string):string|undefined;setState(key:string,value:string):void};
type Options={store:StateStore;storeId:string;definitions?:readonly PromptDefinition[];activeCalls?:()=>number;
 persona:()=>string;ownerPrompt:()=>OwnerPromptSnapshot;standing:()=>{personality:string;relationship:string};
 withBarrier:<T>(fn:()=>Promise<T>)=>Promise<T>;
 context:()=>{system:string;tools:unknown[];dynamicNotes:string[]}};
const object=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const fail=(suffix:string):never=>{throw Error(`prompt_settings_${suffix}`);};
const exact=(input:Record<string,unknown>,keys:string[])=>Object.keys(input).every(key=>keys.includes(key));
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
const MAX_TEXT=100_000,MAX_STATE=32*1024*1024;
function variables(text:string):string[]{return [...new Set([...text.matchAll(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/gu)].map(match=>match[1]))].sort();}
function validateText(text:unknown,definition:PromptDefinition):text is string{
 if(typeof text!=='string'||!text.trim()||text.length>MAX_TEXT)return false;
 const stripped=text.replace(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/gu,'');
 if(stripped.includes('{{'))return false;
 return JSON.stringify(variables(text))===JSON.stringify([...new Set(definition.variables)].sort());
}

/** Synchronous CAS in the existing single authoritative service; no secondary configuration files. */
export class PromptManagement{
 private readonly definitions:readonly PromptDefinition[];
 private readonly byId:Map<string,PromptDefinition>;
 private readonly initialRevision:string;
 private cachedRaw:string|undefined;
 private cached:Saved|undefined;
 constructor(private readonly options:Options){
  this.definitions=options.definitions??PROMPT_DEFINITIONS;
  this.byId=new Map(this.definitions.map(item=>[item.id,item]));
  if(this.byId.size!==this.definitions.length||this.definitions.some(item=>!validateText(item.defaultText,item)))throw Error('prompt_catalog_invalid');
  this.initialRevision=hash(JSON.stringify(this.definitions.map(item=>[item.id,item.defaultText,item.variables])));
 }
 private definition(id:string){const found=this.byId.get(id);if(found)return found;if(['persona.current','owner.current','standing.personality','standing.relationship'].includes(id))return fail('read_only');return fail('not_found');}
 private load():Saved{
  let raw:string|undefined;try{raw=this.options.store.getState(PROMPT_SETTINGS_KEY);}catch{return fail('storage_unavailable');}
  if(raw===undefined)return {schemaVersion:1,revision:this.initialRevision,entries:{}};
  if(raw===this.cachedRaw&&this.cached)return this.cached;
  try{
   if(raw.length>MAX_STATE)throw Error();const saved:unknown=JSON.parse(raw);
   if(!object(saved)||!exact(saved,['schemaVersion','revision','entries'])||saved.schemaVersion!==1||typeof saved.revision!=='string'||!saved.revision||!object(saved.entries))throw Error();
   for(const [id,entry] of Object.entries(saved.entries)){
    const definition=this.byId.get(id);
    if(!definition||!object(entry)||!exact(entry,['text','history'])||!validateText(entry.text,definition)||!Array.isArray(entry.history)||!entry.history.length)throw Error();
    const seen=new Set<string>();
    for(const row of entry.history){
     if(!object(row)||!exact(row,['revision','text','updatedAt','action'])||typeof row.revision!=='string'||!row.revision||seen.has(row.revision)||!validateText(row.text,definition)||typeof row.updatedAt!=='string'||!Number.isFinite(Date.parse(row.updatedAt))||!['default','save','restore'].includes(String(row.action)))throw Error();
     seen.add(row.revision);
    }
    if(entry.history.at(-1).text!==entry.text)throw Error();
   }
   this.cachedRaw=raw;this.cached=saved as Saved;return this.cached;
  }catch{return fail('state_invalid');}
 }
 private defaultHistory(item:PromptDefinition):History{return {revision:`default:${hash(item.defaultText)}`,text:item.defaultText,updatedAt:'1970-01-01T00:00:00.000Z',action:'default'};}
 override(id:string):string|undefined{const value=this.load().entries[id];return value?.text;}
 read(){
  const saved=this.load(),owner=this.options.ownerPrompt(),standing=this.options.standing();
  const entries=this.definitions.map(item=>({...item,text:saved.entries[item.id]?.text??item.defaultText,overridden:saved.entries[item.id]!==undefined&&saved.entries[item.id].text!==item.defaultText,editMode:'template' as string,history:[...(saved.entries[item.id]?.history??[this.defaultHistory(item)])].reverse(),revision:saved.revision,locked:false}));
  const external=(id:string,title:string,text:string,editMode:string,description:string,revision=saved.revision,locked=false)=>({id,group:'人设与当前资料',title,text,defaultText:text,description,usage:'当前服务实际保存的资料；复用原编辑入口',source:'当前连接服务的原权威存储',variables:[] as string[],status:'active' as const,overridden:false,editMode,history:[] as History[],revision,locked});
  entries.unshift(external('persona.current','人设',this.options.persona(),'persona','保存仍使用原人设并发保护，不建立另一份人设。'),external('owner.current','年龄与亲密设定',owner.text,'owner','仅本人从原手动页面编辑，原自动修改锁和所有者状态保留。',owner.revision,owner.locked),external('standing.personality','当前人格记忆',standing.personality,'derived','由已审核记忆投影；请在记忆页修改对应来源记录。'),external('standing.relationship','当前关系画像',standing.relationship,'derived','由已审核记忆投影；请在记忆页修改对应来源记录。'));
  return {schemaVersion:1 as const,revision:saved.revision,storeId:this.options.storeId,activeCalls:this.options.activeCalls?.()??0,entries};
 }
 private commit(id:string,text:string,input:Record<string,unknown>,action:'save'|'restore'){
  const definition=this.definition(id);if(typeof input.revision!=='string'||!input.revision||!validateText(text,definition))return fail('input_invalid');
  const previous=this.load();if(input.revision!==previous.revision)return fail('revision_conflict');if((this.options.activeCalls?.()??0)>0)return fail('active_calls');
  const current=previous.entries[id]?.text??definition.defaultText;if(current===text)return this.read();
  const next:Saved=structuredClone(previous);next.revision=randomUUID();
  const history=next.entries[id]?.history??[this.defaultHistory(definition)];
  history.push({revision:next.revision,text,updatedAt:new Date().toISOString(),action});next.entries[id]={text,history};
  const raw=JSON.stringify(next);if(raw.length>MAX_STATE)return fail('history_full');
  try{this.options.store.setState(PROMPT_SETTINGS_KEY,raw);}catch{return fail('storage_unavailable');}
  // Read the authoritative bytes back before reporting success; a failed write never updates runtime cache.
  const written=this.load();if(written.revision!==next.revision)return fail('storage_unavailable');
  return this.read();
 }
 update(id:string,input:unknown){
  this.definition(id);if(!object(input)||!exact(input,['revision','text'])||typeof input.text!=='string')return fail('input_invalid');
  return this.commit(id,input.text,input,'save');
 }
 restore(id:string,input:unknown){
  const definition=this.definition(id);if(!object(input)||!exact(input,['revision','targetRevision'])||(input.targetRevision!==undefined&&typeof input.targetRevision!=='string'))return fail('input_invalid');
  const previous=this.load();const histories=previous.entries[id]?.history??[this.defaultHistory(definition)];
  const text=input.targetRevision===undefined?definition.defaultText:histories.find(row=>row.revision===input.targetRevision)?.text;
  if(text===undefined)return fail('history_not_found');return this.commit(id,text,input,'restore');
 }
 preview(input:unknown){
  if(!object(input)||!exact(input,['id','text','values'])||typeof input.id!=='string')return fail('input_invalid');
  const definition=this.definition(input.id),saved=this.load(),text=input.text??saved.entries[input.id]?.text??definition.defaultText;
  if(!validateText(text,definition))return fail('input_invalid');
  const values=input.values??{};if(!object(values)||Object.entries(values).some(([key,value])=>!definition.variables.includes(key)||typeof value!=='string'||value.length>MAX_TEXT))return fail('input_invalid');
  const unresolved=definition.variables.filter(key=>!Object.hasOwn(values,key));
  // Leave missing variables visibly unresolved; preview must not invent user data.
  const filled=Object.fromEntries(definition.variables.map(key=>[key,values[key]??`{{${key}}}`]));
  return {id:input.id,text:renderPromptTemplate(text,filled as Record<string,string>),unresolved,revision:saved.revision};
 }
 context(){return {revision:this.load().revision,...this.options.context()};}
 withBarrier<T>(fn:()=>Promise<T>){return this.options.withBarrier(fn);}
}

export function installPromptManagementRoutes(app:Express,service:PromptManagement){
 const errors:Record<string,{status:number;text:string}>={
  input_invalid:{status:400,text:'正文不能为空或过长；请保留列出的变量，且不要添加未知变量。'},
  revision_conflict:{status:409,text:'提示词已在其他端更新，草稿仍保留。复制草稿后请刷新核对。'},
  active_calls:{status:409,text:'请结束当前通话后再保存提示词。'},
  read_only:{status:403,text:'此项使用原编辑入口，不能通过模板接口修改。'},
  not_found:{status:404,text:'没有找到这项提示词。'},history_not_found:{status:404,text:'没有找到指定历史版本。'},
  history_full:{status:409,text:'提示词历史已达到存储上限，原记录保留。请先导出备份后联系维护。'},
  state_invalid:{status:503,text:'已保存提示词状态异常，原记录已保留，未恢复默认。'},
  storage_unavailable:{status:503,text:'暂时无法确认提示词保存状态，请保留草稿后重试。'},
 };
 const run=async(response:Response,fn:()=>unknown|Promise<unknown>)=>{
  response.setHeader('Cache-Control','no-store');try{response.json(await fn());}catch(error){const raw=error instanceof Error?error.message:'';const name=raw.startsWith('prompt_settings_')?raw.slice('prompt_settings_'.length):'storage_unavailable';const entry=Object.hasOwn(errors,name)?errors[name]:errors.storage_unavailable;response.status(entry.status).json({error:entry.text,errorCode:`prompt_settings_${Object.hasOwn(errors,name)?name:'storage_unavailable'}`});}
 };
 app.get('/api/prompts',(_request,response)=>run(response,()=>service.read()));
 app.get('/api/prompts/context',(_request,response)=>run(response,()=>service.context()));
 app.post('/api/prompts/preview',(request,response)=>run(response,()=>service.preview(request.body)));
 app.put('/api/prompts/:id',(request,response)=>run(response,()=>service.withBarrier(async()=>service.update(String(request.params.id),request.body))));
 app.post('/api/prompts/:id/restore',(request,response)=>run(response,()=>service.withBarrier(async()=>service.restore(String(request.params.id),request.body))));
}
