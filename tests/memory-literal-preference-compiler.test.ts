import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {SumoerMemory} from '../server/memory.js';import {ConversationStore} from '../server/store.js';
import {buildLiteralPreference} from '../server/memory/admission.js';
import * as admission from '../server/memory/admission.js';
import * as sourceCompiler from '../server/memory/source-compiler.js';
import * as evidence from '../server/memory/evidence.js';
import * as sourcePolicy from '../server/memory/asr-source-policy.js';
import {captureVoiceRecognition,persistRecognitionEvidence} from '../server/asr-evidence.js';
import type {DreamTurn} from '../server/memory/dream-evidence.js';
const prior='我们聊聊读书。',current='我读书时喜欢用蓝色书签，请记住这个偏好。';
const original:DreamTurn[]=[{id:1,sessionId:'s',role:'user',content:prior},{id:2,sessionId:'s',role:'user',content:current}];
const clean:Array<()=>void>=[];afterEach(()=>{vi.restoreAllMocks();for(const f of clean.splice(0))f();});
it('builds one canonical candidate without treating it as a new raw user turn',()=>{
 const before=structuredClone(original);expect(buildLiteralPreference(original,current)).toEqual({memory:'用户读书时喜欢用蓝色书签。',kind:'preference',evidence:[current],semantics:{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'}});expect(original).toEqual(before);
});
it('real preparation saves canonical direct sources, checks parser/fidelity/ASR, and is idempotent without model rewriting',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'sumoer-contextual-color-'));const store=new ConversationStore(join(dir,'data.db'));clean.push(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 store.appendTurn('s','user',prior);store.appendTurn('s','user',current);const before=store.listSessionTurns('s');
 const cards=new Map<string,any>();const backend={getAll:vi.fn(async()=>({results:[...cards.values()]})),search:vi.fn(async()=>({results:[...cards.values()]})),get:vi.fn(async(id:string)=>cards.get(id)),add:vi.fn(async(memory:string,{metadata}:any)=>{cards.set('green',{id:'green',memory,metadata:structuredClone(metadata)});return {results:[{id:'green'}]};}),update:vi.fn(async()=>{})};
 const complete=vi.fn(async()=>{throw new Error('不允许模型重写确定字段变更');});const service=new SumoerMemory(store,'unused',{}, {memory:backend as any,completeChat:complete});
 const minor=vi.spyOn(service as any,'getMinorRoleRecord'),reconcile=vi.spyOn(service as any,'reconcileAndWrite'),admit=vi.spyOn(admission,'assessMemoryAdmission');
 const parser=vi.spyOn(sourceCompiler,'parseSourceCompilation'),fidelity=vi.spyOn(evidence,'sourceFidelityProblem'),eligibility=vi.spyOn(sourcePolicy,'assertMemorySourcesEligible'),write=vi.spyOn(store,'setState');
 const result=await service.prepareMemoryTurn({sessionId:'s',responseId:'save-green',userText:current});
 expect(result.receipt,JSON.stringify(result.receipt)).toMatchObject({written:1,rejected:0,failed:0});expect(complete).not.toHaveBeenCalled();
 expect(minor).toHaveBeenCalled();expect(reconcile).toHaveBeenCalled();expect(admit).toHaveBeenCalled();expect(parser).toHaveBeenCalled();expect(parser.mock.calls.some(args=>JSON.parse(args[0]).claims[0]?.memory==='用户读书时喜欢用蓝色书签。'&&args[3]===current)).toBe(true);expect(fidelity).toHaveBeenCalled();expect(eligibility).toHaveBeenCalled();
 const record=evidence.readLedger(store).records.green;expect(record).toMatchObject({kind:'preference',subject:'user',world:'real',category:'stable_fact',evidenceStatus:'direct',status:'current'});expect(record.memory).toContain('用户读书时喜欢用蓝色书签。');expect(record.memory).not.toMatch(/成功|强调|要求|此前|红色/u);expect(record.sources.map(s=>s.original)).toEqual([current]);expect(record.sources.every(s=>s.sourceVersion===1&&s.turnId)).toBe(true);expect(store.listSessionTurns('s')).toEqual(before);
 await service.prepareMemoryTurn({sessionId:'s',responseId:'save-green',userText:current});expect(backend.add).toHaveBeenCalledOnce();const repeated=await service.prepareMemoryTurn({sessionId:'s',responseId:'same-current-again',userText:current});expect(repeated.receipt).toMatchObject({existing:1,written:0});expect(backend.add).toHaveBeenCalledOnce();expect(complete).not.toHaveBeenCalled();expect(write.mock.calls.some(([key])=>key.includes('owner'))).toBe(false);
});

it('rejects pending, mismatched focus, quotations, hypotheses, mixed tasks, communication, owner and non-preferences',()=>{
 for(const content of ['引用：'+current,'假设'+current,'我喜欢用蓝色书签并请你解释原因，请记住这个偏好。','我喜欢你用中文交流，请记住这个偏好。','我喜欢owner设定，请记住这个偏好。','我每天用蓝色书签，请记住这个习惯。','我喜欢这个，请记住这个偏好。','我喜欢用蓝色书签再给书签增加塑料属性，请记住这个偏好。'])expect(buildLiteralPreference([{...original[1],content}],content),content).toBeUndefined();
 expect(buildLiteralPreference([{...original[1],recognition:{id:'p',status:'pending'}}],current)).toBeUndefined();
 expect(buildLiteralPreference(original,'我喜欢用绿色书签，请记住这个偏好。')).toBeUndefined();
 expect(buildLiteralPreference([original[1],{...original[0],content:'其他话题'}],current)).toBeUndefined();
});

it('hydrates persisted ASR pending evidence before considering literal compilation',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'sumoer-literal-pending-'));const store=new ConversationStore(join(dir,'data.db'));clean.push(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 store.appendTurn('s','user',current);const turn=store.listSessionTurns('s')[0];
 const review=captureVoiceRecognition({rawText:current,pcm:Buffer.from([0,0]),sessionId:'s'});review.mode='legacy-reviewed';review.status='pending';review.reasons=['recognition_disagreement'];persistRecognitionEvidence(store,turn,review);
 const hydrated=sourcePolicy.hydrateMemoryTurns(store,[{...turn,recognition:{id:review.id,status:'clear'}}]);expect(hydrated[0].recognition?.status).toBe('pending');expect(buildLiteralPreference(hydrated,current)).toBeUndefined();
 const complete=vi.fn(async()=>{throw Error('pending must not call model');}),add=vi.fn();const service=new SumoerMemory(store,'unused',{}, {memory:{getAll:async()=>({results:[]}),search:async()=>({results:[]}),add} as any,completeChat:complete});
 const result=await service.prepareMemoryTurn({sessionId:'s',responseId:'pending-literal',userText:current});expect(result.receipt?.written||0).toBe(0);expect(add).not.toHaveBeenCalled();expect(complete).not.toHaveBeenCalled();
});
it('keeps polarity and refuses invented literal properties through the ordinary source compiler',()=>{
 for(const predicate of ['不喜欢','更喜欢','偏好','习惯']){const content='我'+predicate+'用蓝色书签，请记住这个偏好。';expect(buildLiteralPreference([{...original[1],content}],content)?.memory).toBe('用户'+predicate+'用蓝色书签。');}
 const candidate=buildLiteralPreference(original,current)!;
 expect(()=>sourceCompiler.parseSourceCompilation(JSON.stringify({claims:[{...candidate,memory:'用户读书时喜欢用蓝色塑料书签。'}],dispositions:[],questions:[]}),original,[],current,[],false,true)).toThrow();
});
