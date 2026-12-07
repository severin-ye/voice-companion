import {it,expect,vi,afterEach} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';import{tmpdir}from'node:os';import{join}from'node:path';
import{ConversationStore}from'../server/store.js';import{SumoerMemory}from'../server/memory.js';
import{isExplicitMemoryRequest}from'../server/memory/rules.js';
import{readLedger,deriveRecord}from'../server/memory/evidence.js';
import{guardMemoryAcknowledgements}from'../shared/memory-ack.js';import{memoryWriteReceipt}from'../shared/memory-write.js';
import {ExplicitMemoryCoordinator} from '../server/explicit-memory.js';
import {communicationCorrectionFixture} from './fixtures/communication-correction.js';
const cleanup:Array<()=>void>=[];afterEach(()=>{vi.useRealTimers();while(cleanup.length)cleanup.pop()!()});
it('memory status questions never become new save instructions; conditional commands remain writes',()=>{
 for(const q of ['你记住没有呀？','你记住了吗','刚才那条保存成功了吗？','记住了没有？'])expect(isExplicitMemoryRequest(q),q).toBe(false);
 for(const q of ['还没记住的话请记住我喜欢蓝色。','你记住没有？没记住就请记住这条。','嗯，你把这件事情记住了。'])expect(isExplicitMemoryRequest(q),q).toBe(true);
});
it.each([{written:1},{rejected:1,reasons:['来源不足']},{failed:1,reasons:['服务不可用']}])('status reads the last actual receipt without extraction: %j',async shape=>{
 const t=fixture();const receipt=memoryWriteReceipt(shape);t.store.setState('mem0.turn-write.index.v1',JSON.stringify(['old']));t.store.setState('mem0.turn-write.v1.old',JSON.stringify({input:{sessionId:'s',userText:'请记住内容'},attempts:1,receipt}));
 const save=vi.spyOn(t.service,'ensureTurnMemory');const result=await t.service.prepareMemoryTurn({sessionId:'s',responseId:'status',userText:'你记住没有呀？'});
 expect(result.receipt).toEqual(receipt);expect(save).not.toHaveBeenCalled();expect(t.complete).not.toHaveBeenCalled();
 await t.service.ensureTurnMemory({sessionId:'s',responseId:'observe-status',userText:'你记住没有呀？'});expect(t.complete).not.toHaveBeenCalled();expect(t.store.getState('mem0.turn-write.v1.observe-status')).toBeUndefined();
});
it('status bypasses the session preparation queue and reports processing without saving again',async()=>{
 const t=fixture();let release!:(r:any)=>void;vi.spyOn(t.service,'ensureTurnMemory').mockImplementation(()=>new Promise(r=>{release=r}));
 const write=t.service.prepareMemoryTurn({sessionId:'s',responseId:'pending',userText:'请记住我喜欢蓝色。'});await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 t.store.setState('mem0.turn-write.index.v1',JSON.stringify(['pending']));t.store.setState('mem0.turn-write.v1.pending',JSON.stringify({input:{sessionId:'s',userText:'请记住我喜欢蓝色。'},attempts:1}));
 const status=await Promise.race([t.service.prepareMemoryTurn({sessionId:'s',responseId:'query',userText:'你记住没有呀？'}),new Promise<undefined>(r=>setTimeout(r,100))]);
 expect(status?.feedback).toContain('还在核对');expect(t.service.ensureTurnMemory).toHaveBeenCalledTimes(1);release(memoryWriteReceipt({written:1}));await write;
});
it('status follows a source-repaired card without restating the old receipt as current truth',async()=>{
 const t=fixture();const old=deriveRecord('old','以后回答向东。','preference',{status:'superseded',replacedByIds:['new']}),current=deriveRecord('new','以后回答向西。','preference',{});
 old.status='superseded';t.store.setState('sumoer.memory-ledger.v2',JSON.stringify({schemaVersion:2,records:{old,new:current},versions:{old:[old],new:[current]},migratedIds:[]}));
 const raw=JSON.stringify({input:{sessionId:'s',userText:'请记住这个'},attempts:1,receipt:memoryWriteReceipt({written:1,cardIds:['old'],savedContents:['以后回答向东。']})});
 t.store.setState('mem0.turn-write.index.v1',JSON.stringify(['save']));t.store.setState('mem0.turn-write.v1.save',raw);
 const result=await t.service.prepareMemoryTurn({sessionId:'s',responseId:'check',userText:'你记住没有呀？'});
 expect(result.feedback).toContain('向西');expect(result.feedback).not.toContain('向东');expect(t.complete).not.toHaveBeenCalled();expect(t.store.getState('mem0.turn-write.v1.save')).toBe(raw);
});
it('coordinator and foreground share one preparation/write for the same response',async()=>{
 const t=fixture();let release!:(r:any)=>void;const save=vi.spyOn(t.service,'ensureTurnMemory').mockImplementation(()=>new Promise(r=>{release=r}));
 const coordinator=new ExplicitMemoryCoordinator(t.store,t.service);coordinator.enqueue('shared','s','请记住我喜欢蓝色。');
 const foreground=t.service.prepareMemoryTurn({sessionId:'s',responseId:'shared',userText:'请记住我喜欢蓝色。'});
 await vi.waitFor(()=>expect(release).toBeTypeOf('function'));expect(save).toHaveBeenCalledTimes(1);release(memoryWriteReceipt({written:1,cardIds:['synthetic']}));
 expect((await foreground).receipt?.written).toBe(1);await coordinator.waitForIdle();expect(save).toHaveBeenCalledTimes(1);expect(t.store.getMemoryInstructionJob('shared')).toMatchObject({status:'completed',receipt:{written:1}});
});
it('rule checking receives paired communication adoption and complete role context without waiving rules',async()=>{
 const t=fixture();(t.service as any).memory.getAll=async()=>({results:[{id:'rule',memory:'记忆规则\n不要擅自记录未经确认的猜测。',metadata:{kind:'rule'}}]});
 t.complete.mockImplementation(async()=>({provider:'deepseek',text:JSON.stringify({allow:false,reason:'测试明确禁令仍拒绝'})}));
 const contextTurns=communicationCorrectionFixture,quote=contextTurns[3].content;const contextEvidence=[{turnId:304,role:'assistant',quote}];
 const metadata={subject:'user',world:'real',category:'communication_preference',contextTurns,contextEvidence,evidence:[contextTurns[4].content,contextTurns[6].content]};
 expect(await (t.service as any).allowedByStoredRules({title:'表达',content:quote,kind:'preference'},metadata)).toBe(false);
 const input=JSON.parse((t.complete.mock.calls[0] as any)[0].user);expect(input.contextTurns).toEqual(contextTurns);expect(input.contextEvidence).toEqual(contextEvidence);expect(input.adoptedGuidanceSources).toContainEqual(expect.objectContaining({turnId:304,adoption:contextTurns[4].content}));
 expect(input.adoptedGuidanceSources).not.toContainEqual(expect.objectContaining({turnId:306}));expect(metadata).toMatchObject({rejectionCode:'rule_prohibition'});
});
function fixture(){const dir=mkdtempSync(join(tmpdir(),'sumoer-explicit-save-'));const store=new ConversationStore(join(dir,'data.db'));cleanup.push(()=>{store.close();rmSync(dir,{recursive:true,force:true})});const complete=vi.fn(async()=>({provider:'deepseek' as const,text:JSON.stringify({claims:[],dispositions:[],questions:[{reason:'保存对象不明确',question:'具体保存哪一句？'}]})}));const service=new SumoerMemory(store,'unused',{}, {memory:{getAll:async()=>({results:[]}),search:async()=>({results:[]})} as any,completeChat:complete});return{store,service,complete}}
it('explicitly adopted correction is compiled verbatim with both original sources and no generative pronoun rewrite',async()=>{
 const t=fixture(),turns=communicationCorrectionFixture;
 const compiled=await(t.service as any).compileSourceClaims(turns,[],turns.at(-1)!.content);
 expect(compiled.claims).toEqual([expect.objectContaining({memory:turns[3].content,evidence:[turns[4].content,turns[6].content],
   contextEvidence:[{turnId:304,role:'assistant',quote:turns[3].content}]})]);
 expect(t.complete).not.toHaveBeenCalled();
});
it('contextual write-in request is preprocessed through the default compiler',async()=>{const t=fixture();t.store.appendTurn('s','user','海岸大学是现在就读的学校。');t.store.appendTurn('s','user','那你现在写进去吧');const result=await t.service.prepareMemoryTurn({sessionId:'s',responseId:'save',userText:'那你现在写进去吧'});expect(result.receipt).toBeDefined();expect(t.complete).toHaveBeenCalled();});
it('an explicitly proposed repair preserves exact paired adoption without a new model paraphrase',async()=>{
 const t=fixture(),turns=communicationCorrectionFixture,quote=turns[3].content;
 const record=deriveRecord('old',turns[5].content,'preference',{subject:'user',world:'real',category:'communication_preference',sources:[{turnId:turns[0].id,sessionId:turns[0].sessionId,role:'user',quote:turns[0].content,original:turns[0].content,sourceVersion:1}]});
 const proposal={claims:[{memory:quote,kind:'preference',evidence:[turns[4].content,turns[6].content],contextEvidence:[{turnId:turns[3].id,role:'assistant',quote}],semantics:{subject:'user',world:'real',category:'communication_preference',priority:'P1',lifecycle:'durable'}}],dispositions:[{id:'old',verdict:'replace',claimIndexes:[0],reason:'已确认原句替代助手未确认改述'}],questions:[]};
 const result=await(t.service as any).compileSourceClaims(turns,[record],undefined,proposal);
 expect(result.claims[0].memory).toBe(quote);expect(result.questions).toEqual([]);expect(t.complete).not.toHaveBeenCalled();
 await expect((t.service as any).compileSourceClaims(turns,[record],undefined,{...proposal,claims:[{...proposal.claims[0],contextEvidence:[{turnId:turns[5].id,role:'assistant',quote:turns[5].content}]}]})).rejects.toThrow();
});
it('closed clarification quotes the nearest topic rather than an older first-person preference',async()=>{const t=fixture();vi.spyOn(t.service,'ensureTurnMemory').mockResolvedValueOnce(memoryWriteReceipt({rejected:1,issues:[{code:'missing_evidence',reason:'没有明确对象',question:'具体保存哪一句？'}]}));t.store.appendTurn('s','user','我喜欢简短回答。');t.store.appendTurn('s','user','海岸大学是现在就读的学校。');t.store.appendTurn('s','user','把这个牢牢记住');const r=await t.service.prepareMemoryTurn({sessionId:'s',responseId:'topic',userText:'把这个牢牢记住'});expect(r.feedback).toContain('海岸大学是现在就读的学校。');expect(r.feedback).not.toContain('我喜欢简短回答');});
it('long conversations compile a bounded identity-preserving live source window',async()=>{const t=fixture();for(let i=0;i<405;i++)t.store.appendTurn('s','user','普通历史话题第'+i+'项。');const focus='请记住我在海岸大学学习。';t.store.appendTurn('s','user',focus);const before=t.store.listSessionTurns('s');await t.service.ensureTurnMemory({sessionId:'s',responseId:'long',userText:focus});expect(t.complete).toHaveBeenCalled();const input=JSON.parse((t.complete.mock.calls[0] as any)[0].user);expect(input.contextTurns.length).toBeLessThanOrEqual(400);expect(input.contextTurns.some((x:any)=>x.content===focus&&x.id)).toBe(true);expect(t.store.listSessionTurns('s')).toEqual(before);});
it('unresolved save is pending, not a request to repeat confirmation after eight seconds',async()=>{vi.useFakeTimers();let done!:(v:any)=>void;const waiting=new Promise<any>(r=>done=r);async function* stream(){yield '我已经记住了。'}const work=(async()=>{let out='';for await(const s of guardMemoryAcknowledgements(stream(),()=>waiting))out+=s;return out})();await vi.advanceTimersByTimeAsync(8001);const text=await work;expect(text).toContain('还在核对');expect(text).not.toContain('稍后再试');done(memoryWriteReceipt({written:1}));});

it('trimmed confirmation retains real raw user sources and completes the default write path',async()=>{
 const t=fixture();const original='  把这个牢牢记住  ';const fact='海岸大学是现在就读的学校。';t.store.appendTurn('s','user',fact);t.store.appendTurn('s','user',original);
 vi.spyOn(t.service,'ensureTurnMemory').mockResolvedValueOnce(memoryWriteReceipt({rejected:1,issues:[{code:'missing_evidence',reason:'没有明确对象',question:'具体保存哪一句？'}]}));
 const first=await t.service.prepareMemoryTurn({sessionId:'s',responseId:'raw-a',userText:original});
 t.store.appendTurn('s','assistant',first.feedback!);t.store.appendTurn('s','user','对');
 const cards=new Map<string,any>();const backend=(t.service as any).memory;backend.add=async(memory:string,{metadata}:any)=>{cards.set('saved',{id:'saved',memory,metadata});return{results:[{id:'saved'}]}};backend.get=async(id:string)=>cards.get(id);backend.getAll=async()=>({results:[...cards.values()]});
 t.complete.mockImplementation(async()=>({provider:'deepseek',text:JSON.stringify({claims:[{memory:'用户现在就读于海岸大学。',kind:'fact',evidence:[fact],semantics:{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'}}],dispositions:[],questions:[]})}));
 const r=await t.service.prepareMemoryTurn({sessionId:'s',responseId:'raw-b',userText:'对'});expect(r.receipt?.written).toBe(1);expect(r.feedback).toContain('海岸大学');expect(t.store.listSessionTurns('s').some(x=>x.content===original.trim())).toBe(true);expect(readLedger(t.store).records.saved.sources.some(x=>x.quote===fact&&x.turnId)).toBe(true);
});
it('prepared persisted feedback bypasses an unresolved second confirmation',async()=>{async function* stream(){yield '我已经记住了。我已经保存了。'}const confirm=vi.fn(()=>new Promise<any>(()=>{}));let text='';for await(const part of guardMemoryAcknowledgements(stream(),confirm,undefined,{feedback:'已保存学校资料。'}))text+=part;expect(confirm).not.toHaveBeenCalled();expect(text.split('已保存学校资料').length-1).toBe(1);});
it('persisted feedback overrides a model denial of this save, not only success claims',async()=>{async function* stream(){yield '我听懂了，但还没有写入记忆。我不能直接保存，你要再说一次让我记住。'}let text='';for await(const part of guardMemoryAcknowledgements(stream(),undefined,undefined,{feedback:'这次记忆已经保存：学校资料。'}))text+=part;expect(text).not.toContain('还没有写入');expect(text).not.toContain('不能直接保存');expect(text).not.toContain('再说一次');expect(text.split('这次记忆已经保存').length-1).toBe(1);});

it('deictic writes need context and do not turn writing tasks into memory instructions',()=>{expect(isExplicitMemoryRequest('那你现在写进去吧')).toBe(false);expect(isExplicitMemoryRequest('那你现在写进去吧','帮我写一段小说，主角住在海边。')).toBe(false);expect(isExplicitMemoryRequest('那你现在写进去吧','父亲在家中开学堂教书。')).toBe(true);expect(isExplicitMemoryRequest('把这个保存下来','这是我的作品文案。')).toBe(false);});

it('write-in adopts the immediately preceding real user source and writes without a second confirmation',async()=>{const t=fixture();const fact='父亲在家中开学堂教书。';t.store.appendTurn('s','user',fact);t.store.appendTurn('s','user','那你现在写进去吧');const backend=(t.service as any).memory;let saved:any;backend.get=async()=>saved;backend.getAll=async()=>({results:saved?[saved]:[]});backend.add=async(memory:string,{metadata}:any)=>{saved={id:'direct',memory,metadata};return{results:[{id:'direct'}]}};t.complete.mockImplementation(async()=>({provider:'deepseek',text:JSON.stringify({claims:[{memory:'用户的父亲在家中开学堂教书。',kind:'fact',evidence:[fact],semantics:{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'}}],dispositions:[],questions:[]})}));const r=await t.service.prepareMemoryTurn({sessionId:'s',responseId:'direct',userText:'那你现在写进去吧'});expect(r.receipt?.written).toBe(1);expect(r.feedback).toContain('父亲');expect(readLedger(t.store).records.direct.sources.some(x=>x.quote===fact&&x.turnId)).toBe(true);});
