import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {SumoerMemory} from '../server/memory.js';import {ConversationStore} from '../server/store.js';
import {buildContextualColorPreference} from '../server/memory/admission.js';
import * as sourceCompiler from '../server/memory/source-compiler.js';
import * as evidence from '../server/memory/evidence.js';
import * as sourcePolicy from '../server/memory/asr-source-policy.js';
import type {DreamTurn} from '../server/memory/dream-evidence.js';
const prior='以前我说过喜欢给备用资料柜使用红色文件夹。',current='现在换成绿色请更新，但没执行成功就别说已经改好了。';
const original:DreamTurn[]=[{id:1,sessionId:'s',role:'user',content:prior},{id:2,sessionId:'s',role:'user',content:current}];
const clean:Array<()=>void>=[];afterEach(()=>{vi.restoreAllMocks();for(const f of clean.splice(0))f();});
it('builds one canonical candidate without treating it as a new raw user turn',()=>{
 const before=structuredClone(original);expect(buildContextualColorPreference(original,current)).toEqual({memory:'用户喜欢给备用资料柜使用绿色文件夹。',kind:'preference',evidence:[prior,current],semantics:{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'}});expect(original).toEqual(before);
});
it('real preparation saves canonical direct sources, checks parser/fidelity/ASR, and is idempotent without model rewriting',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'sumoer-contextual-color-'));const store=new ConversationStore(join(dir,'data.db'));clean.push(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 store.appendTurn('s','user',prior);store.appendTurn('s','user',current);const before=store.listSessionTurns('s');
 const cards=new Map<string,any>();const backend={getAll:vi.fn(async()=>({results:[...cards.values()]})),search:vi.fn(async()=>({results:[...cards.values()]})),get:vi.fn(async(id:string)=>cards.get(id)),add:vi.fn(async(memory:string,{metadata}:any)=>{cards.set('green',{id:'green',memory,metadata:structuredClone(metadata)});return {results:[{id:'green'}]};}),update:vi.fn(async()=>{})};
 const complete=vi.fn(async()=>{throw new Error('不允许模型重写确定字段变更');});const service=new SumoerMemory(store,'unused',{}, {memory:backend as any,completeChat:complete});
 const parser=vi.spyOn(sourceCompiler,'parseSourceCompilation'),fidelity=vi.spyOn(evidence,'sourceFidelityProblem'),eligibility=vi.spyOn(sourcePolicy,'assertMemorySourcesEligible'),write=vi.spyOn(store,'setState');
 const result=await service.prepareMemoryTurn({sessionId:'s',responseId:'save-green',userText:current});
 expect(result.receipt,JSON.stringify(result.receipt)).toMatchObject({written:1,rejected:0,failed:0});expect(complete).not.toHaveBeenCalled();
 expect(parser).toHaveBeenCalled();expect(parser.mock.calls.some(args=>JSON.parse(args[0]).claims[0]?.memory==='用户喜欢给备用资料柜使用绿色文件夹。'&&args[3]===current)).toBe(true);expect(fidelity).toHaveBeenCalled();expect(eligibility).toHaveBeenCalled();
 const record=evidence.readLedger(store).records.green;expect(record).toMatchObject({kind:'preference',subject:'user',world:'real',category:'stable_fact',evidenceStatus:'direct',status:'current'});expect(record.memory).toContain('用户喜欢给备用资料柜使用绿色文件夹。');expect(record.memory).not.toMatch(/成功|强调|要求|此前|红色/u);expect(record.sources.map(s=>s.original)).toEqual(expect.arrayContaining([prior,current]));expect(record.sources.every(s=>s.sourceVersion===1&&s.turnId)).toBe(true);expect(store.listSessionTurns('s')).toEqual(before);
 await service.prepareMemoryTurn({sessionId:'s',responseId:'save-green',userText:current});expect(backend.add).toHaveBeenCalledOnce();const repeated=await service.prepareMemoryTurn({sessionId:'s',responseId:'same-current-again',userText:current});expect(repeated.receipt).toMatchObject({existing:1,written:0});expect(backend.add).toHaveBeenCalledOnce();expect(complete).not.toHaveBeenCalled();expect(write.mock.calls.some(([key])=>key.includes('owner'))).toBe(false);
});
it('does not build candidates for other values, objects, multiple colors or excluded evidence',()=>{
 for(const content of ['现在换成绿色书签请更新。','引用：'+current,'假设'+current,'现在换成owner绿色请更新。','现在换成绿色请更新，再给文件夹加塑料属性。'])expect(buildContextualColorPreference([original[0],{...original[1],content}],content)).toBeUndefined();
 for(const turns of [
 [{...original[0],recognition:{id:'p',status:'pending' as const}},original[1]],
 [original[0],{...original[1],recognition:{id:'p',status:'pending' as const}}],
 [{...original[0],sessionId:'other'},original[1]],
 [{...original[0],content:prior.replace('红色文件夹','红色文件夹与蓝色书签')},original[1]],
 [original[0],{role:'user' as const,sessionId:'s',content:'我们聊聊工作。'},original[1]],
 ])expect(buildContextualColorPreference(turns,current)).toBeUndefined();
 expect(buildContextualColorPreference(original,'现在换成蓝色请更新。')).toBeUndefined();
});
it('generated candidates still fail the ordinary parser for missing source, wrong focus and inferred evidence',()=>{
 const candidate=buildContextualColorPreference(original,current)!;const raw=(claim:any)=>JSON.stringify({claims:[claim],dispositions:[],questions:[]});
 expect(()=>sourceCompiler.parseSourceCompilation(raw({...candidate,evidence:[prior]}),original,[],current)).toThrow(/当前原话/u);
 expect(()=>sourceCompiler.parseSourceCompilation(raw(candidate),[original[1]],[],current)).toThrow(/原话/u);
 expect(()=>sourceCompiler.parseSourceCompilation(raw({...candidate,semantics:{...candidate.semantics,evidenceStatus:'inferred'}}),original,[],current)).toThrow(/未核实/u);
 expect(sourceCompiler.parseSourceCompilation(raw({...candidate,memory:'用户喜欢给备用资料柜使用绿色塑料文件夹。'}),original,[],current,[],false,true).claims).toHaveLength(0);
});

it('does not replace a basic-color substring inside compound old colors',()=>{
 for(const old of ['粉红色','深蓝色','浅红色','桃红色','宝蓝色'])expect(buildContextualColorPreference([{...original[0],content:prior.replace('红色',old)},original[1]],current)).toBeUndefined();
});
