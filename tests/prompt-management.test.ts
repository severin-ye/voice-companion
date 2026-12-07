import {afterEach,describe,expect,it} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer,type Server} from 'node:http';
import express from 'express';
import {ConversationStore} from '../server/store.js';
import {OwnerPromptStore} from '../server/owner-prompt.js';
import {PromptManagement,installPromptManagementRoutes,PROMPT_SETTINGS_KEY} from '../server/prompt-management.js';
import {createAccessPolicy,installAccess} from '../server/access.js';
import {PROMPT_DEFINITIONS} from '../shared/prompt-catalog.js';

const cleanup:Array<()=>void|Promise<void>>=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});
const definitions=[{id:'test.reply',group:'对话',title:'测试回复',description:'用于受控测试',usage:'测试调用',source:'test:1',defaultText:'回答{{message}}，保持自然。',variables:['message'],status:'active' as const}];
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'sumoer-prompts-'));cleanup.push(()=>rmSync(dir,{recursive:true,force:true}));
 const store=new ConversationStore(join(dir,'conversations.db'));cleanup.push(()=>store.close());
 const owner=new OwnerPromptStore(store);owner.configureOwner('controlled-owner-key-'.repeat(3));owner.lock({expectedRevision:owner.read().revision,ownerKey:'controlled-owner-key-'.repeat(3)});
 let calls=0;
 const options={store,storeId:'controlled-store',definitions,activeCalls:()=>calls,persona:()=> '受控人设正文',ownerPrompt:()=>owner.read(),standing:()=>({personality:'已核对的人格',relationship:'已核对的关系'}),withBarrier:async<T>(fn:()=>Promise<T>)=>fn(),context:()=>({system:'受控组装预览',tools:[],dynamicNotes:['不调用模型']})};
 const service=new PromptManagement(options);
 return{dir,store,owner,service,options,setCalls:(v:number)=>{calls=v;}};
}
describe('shared durable prompt management',()=>{
 it('exposes and previews every packaged template through the same management path',()=>{
  const f=fixture(),service=new PromptManagement({...f.options,definitions:undefined}),snapshot=service.read();
  for(const definition of PROMPT_DEFINITIONS){
   const entry=snapshot.entries.find(item=>item.id===definition.id);expect(entry?.text).toBe(definition.defaultText);
   const preview=service.preview({id:definition.id,values:Object.fromEntries(definition.variables.map(name=>[name,'受控动态资料']))});
   expect(preview.unresolved).toEqual([]);expect(preview.text.trim().length).toBeGreaterThan(0);
  }
 });
 it('saves one authority for two clients and rejects an old edit without changing owner or memory',()=>{
  const f=fixture();f.store.appendTurn('s','user','原话保留');f.store.setState('sumoer.memory-ledger.v2','{"original":true}');
  const owned=f.store.getState('sumoer.owner-prompt.v1'),memory=f.store.getState('sumoer.memory-ledger.v2');
  const other=new PromptManagement(f.options),base=other.read();
  const result=f.service.update('test.reply',{revision:base.revision,text:'先理解{{message}}，再回答。'});
  expect(other.read().entries.find(x=>x.id==='test.reply')?.text).toBe('先理解{{message}}，再回答。');
  expect(()=>other.update('test.reply',{revision:base.revision,text:'过期{{message}}'})).toThrow('prompt_settings_revision_conflict');
  expect(f.service.read().revision).toBe(result.revision);
  expect(f.store.getState('sumoer.owner-prompt.v1')).toBe(owned);expect(f.owner.read().locked).toBe(true);
  expect(f.store.getState('sumoer.memory-ledger.v2')).toBe(memory);expect(f.store.listSessionTurns('s')[0].content).toBe('原话保留');
 });
 it('reopens persisted edits and restores a precise historical version or packaged default as a new change',()=>{
  const f=fixture(),first=f.service.update('test.reply',{revision:f.service.read().revision,text:'第一版{{message}}'});
  const firstVersion=first.entries.find(x=>x.id==='test.reply')!.history[0].revision;
  f.service.update('test.reply',{revision:first.revision,text:'第二版{{message}}'});
  const reopened=new PromptManagement(f.options);expect(reopened.override('test.reply')).toBe('第二版{{message}}');
  const restored=reopened.restore('test.reply',{revision:reopened.read().revision,targetRevision:firstVersion});
  expect(restored.entries.find(x=>x.id==='test.reply')?.text).toBe('第一版{{message}}');
  expect(restored.entries.find(x=>x.id==='test.reply')?.history[0].action).toBe('restore');
  const defaults=reopened.restore('test.reply',{revision:restored.revision});
  expect(defaults.entries.find(x=>x.id==='test.reply')?.text).toBe('回答{{message}}，保持自然。');
  expect(defaults.entries.find(x=>x.id==='test.reply')?.overridden).toBe(false);
  expect(defaults.entries.find(x=>x.id==='test.reply')!.history.length).toBeGreaterThanOrEqual(5);
 });
 it('retains placeholders, rejects invalid writes and cannot write external owner or persona entries',()=>{
  const f=fixture(),revision=f.service.read().revision;
  for(const text of ['', '   ','丢失变量','错误{{other}}','{{message}} {{constructor}}','{{message}} {{bad-name}}','x'.repeat(100001)+'{{message}}']){
   expect(()=>f.service.update('test.reply',{revision,text})).toThrow('prompt_settings_input_invalid');
  }
  expect(()=>f.service.update('test.reply',{revision,text:'{{message}}',unexpected:true})).toThrow('prompt_settings_input_invalid');
  for(const id of ['owner.current','persona.current','standing.personality','__proto__'])expect(()=>f.service.update(id,{revision,text:'不应写入'})).toThrow();
  expect(f.store.getState(PROMPT_SETTINGS_KEY)).toBeUndefined();
 });
 it('allows nested JSON examples while still preserving named template variables',()=>{
  const f=fixture();const text='对{{message}}输出形如 {"review":{"allowed":true}} 的JSON。';
  expect(f.service.update('test.reply',{revision:f.service.read().revision,text}).entries.find(item=>item.id==='test.reply')?.text).toBe(text);
 });
 it('previews a draft non-recursively without saving and exposes current data through original read-only authorities',()=>{
  const f=fixture();const before=f.service.read().revision;
  expect(f.service.preview({id:'test.reply',text:'预览{{message}}',values:{message:'原话{{message}}'}}).text).toBe('预览原话{{message}}');
  expect(f.service.preview({id:'test.reply'}).unresolved).toEqual(['message']);
  expect(f.service.read().revision).toBe(before);expect(f.store.getState(PROMPT_SETTINGS_KEY)).toBeUndefined();
  const entries=f.service.read().entries;
  expect(entries.find(x=>x.id==='persona.current')).toMatchObject({text:'受控人设正文',editMode:'persona'});
  expect(entries.find(x=>x.id==='owner.current')).toMatchObject({locked:true,editMode:'owner'});
  expect(entries.find(x=>x.id==='standing.personality')).toMatchObject({text:'已核对的人格',editMode:'derived'});
  expect(JSON.stringify(entries)).not.toContain('controlled-owner-key');expect(JSON.stringify(entries)).not.toContain('ownerHash');
 });
 it('refuses edits during a call and preserves corrupt state or failed writes rather than silently replacing them',()=>{
  const f=fixture();f.setCalls(1);expect(()=>f.service.update('test.reply',{revision:f.service.read().revision,text:'{{message}}'})).toThrow('prompt_settings_active_calls');f.setCalls(0);
  f.store.setState(PROMPT_SETTINGS_KEY,'corrupt retained evidence');expect(()=>f.service.read()).toThrow('prompt_settings_state_invalid');
  expect(()=>f.service.override('test.reply')).toThrow('prompt_settings_state_invalid');expect(f.store.getState(PROMPT_SETTINGS_KEY)).toBe('corrupt retained evidence');
  const broken=new PromptManagement({...f.options,store:{getState:()=>undefined,setState:()=>{throw Error('PRIVATE failure');}}});
  expect(()=>broken.update('test.reply',{revision:broken.read().revision,text:'{{message}}'})).toThrow(/^prompt_settings_storage_unavailable$/);
 });
 it('advances the complete backup generation on template-only changes',()=>{
  const f=fixture(),before=f.store.memoryBackupRevision();f.service.update('test.reply',{revision:f.service.read().revision,text:'更新{{message}}'});expect(f.store.memoryBackupRevision()).not.toBe(before);
 });
});
it('protects HTTP routes, queues mutations, returns clear conflicts and never writes on previews',async()=>{
 const f=fixture(),app=express();app.use(express.json());const token='controlled-access-'.repeat(3),access=createAccessPolicy(token,0,{});installAccess(app,access,token);let barriers=0;
 const service=new PromptManagement({...f.options,withBarrier:async<T>(fn:()=>Promise<T>)=>{barriers++;return fn();}});installPromptManagementRoutes(app,service);
 const server:Server=createServer(app);await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));cleanup.push(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
 const port=(server.address() as {port:number}).port;access.bindPort(port);const url=`http://127.0.0.1:${port}/api/prompts`,headers={'X-Sumoer-Access':token,'Content-Type':'application/json'};
 expect((await fetch(url)).status).toBe(401);expect((await fetch(url+'/test.reply',{method:'PUT',headers:{'Content-Type':'application/json'},body:'{}'})).status).toBe(401);
 const base=await(await fetch(url,{headers})).json();
 const preview=await fetch(url+'/preview',{method:'POST',headers,body:JSON.stringify({id:'test.reply',values:{message:'你好'}})});expect(preview.status).toBe(200);expect((await preview.json()).text).toBe('回答你好，保持自然。');expect(barriers).toBe(0);
 const context=await(await fetch(url+'/context',{headers})).json();expect(context.system).toBe('受控组装预览');expect(context.dynamicNotes).toEqual(['不调用模型']);
 const saved=await fetch(url+'/test.reply',{method:'PUT',headers,body:JSON.stringify({revision:base.revision,text:'共享{{message}}'})});expect(saved.status).toBe(200);expect(barriers).toBe(1);
 const conflict=await fetch(url+'/test.reply',{method:'PUT',headers,body:JSON.stringify({revision:base.revision,text:'旧版{{message}}'})});expect(conflict.status).toBe(409);expect(await conflict.json()).toMatchObject({errorCode:'prompt_settings_revision_conflict'});
 expect((await fetch(url+'/owner.current',{method:'PUT',headers,body:JSON.stringify({revision:(await saved.json()).revision,text:'不允许'})})).status).toBe(403);
 expect((await fetch(url+'/preview',{method:'POST',headers,body:JSON.stringify({id:'constructor'})})).status).toBe(404);
});
