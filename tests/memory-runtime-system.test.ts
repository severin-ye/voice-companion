import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ConversationStore} from '../server/store.js';
import {SumoerMemory} from '../server/memory.js';
import {appendRecord,deriveRecord,LEDGER_KEY,readLedger} from '../server/memory/evidence.js';
import {createMemoryFingerprint} from '../server/memory/cards.js';

const cleanup:Array<()=>void>=[];
afterEach(()=>{while(cleanup.length)cleanup.pop()!()});
const sem={subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'};
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'sumoer-runtime-repair-')),path=join(dir,'test.db');
 let store=new ConversationStore(path); const cards=new Map<string,any>();
 const backend={get:vi.fn(async(id:string)=>cards.get(id)),getAll:vi.fn(async()=>({results:[...cards.values()]})),search:vi.fn(async()=>({results:[]})),
  update:vi.fn(async(id:string,{text,metadata}:any)=>{cards.set(id,{...cards.get(id),...(text?{memory:text}:{}),metadata})}),
  add:vi.fn(async(memory:string,{metadata}:any)=>{const id='new-'+cards.size;cards.set(id,{id,memory,metadata});return{results:[{id}]}})};
 const complete=vi.fn(async()=>{throw Error('unexpected model call')});
 const service=()=>new SumoerMemory(store,'unused',{}, {memory:backend as any,completeChat:complete});
 cleanup.push(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 return{get store(){return store},cards,backend,complete,service,reopen(){store.close();store=new ConversationStore(path)}};
}
it.each([false,true])('authoritative equivalent survives vector miss/restart with serialized acquisition date=%s',async(sourceDate)=>{
 const t=fixture(),text='用户的大学是海岸大学。';t.store.appendTurn('s','user','我的大学是海岸大学。');
 const turns=t.store.listSessionTurns('s'),source={turnId:turns[0].id,sessionId:'s',role:'user',quote:turns[0].content,original:turns[0].content,sourceVersion:1,at:turns[0].createdAt};
 const old=deriveRecord('original','## 学校\n\n'+text,'fact',{...sem,sources:[source],...(sourceDate?{source:'dream-consolidation',validFrom:source.at}:{})});
 const ledger=readLedger(t.store);appendRecord(ledger,old);t.store.setState(LEDGER_KEY,JSON.stringify(ledger));t.cards.set(old.id,{id:old.id,memory:old.memory,metadata:{...old.metadata,...old}});
 const incoming={...sem,source:'conversation',...(sourceDate?{validFrom:source.at}:{}),evidence:[source.quote],contextTurns:turns,semanticReviewed:true,sourceCompilationVerified:true,verifiedClaimMemory:'用户就读于海岸大学。',replaceSupportSources:true};
 const run=()=> (t.service() as any).reconcileAndWriteLocked({kind:'fact',title:'就读大学',content:'用户就读于海岸大学。'},{...incoming});
 expect(await run()).toBe('existing');const versions=readLedger(t.store).versions.original.length;t.reopen();expect(await run()).toBe('existing');
 expect(t.backend.add).not.toHaveBeenCalled();expect(t.complete).not.toHaveBeenCalled();expect(Object.keys(readLedger(t.store).records)).toEqual(['original']);
 expect(readLedger(t.store).versions.original).toHaveLength(versions);
});
it('default source compiler repairs an omitted conditional preference once and preserves its source',async()=>{
 const t=fixture(),focus='以后讲睡前故事时，要讲完整，不要讲到一半就停。';t.store.appendTurn('s','user',focus);
 const service=t.service(),compile=vi.spyOn(service as any,'compileSourceClaims');
 compile.mockResolvedValueOnce({claims:[],dispositions:[],questions:[]}).mockResolvedValueOnce({claims:[{memory:focus,kind:'preference',evidence:[focus],semantics:{...sem,category:'communication_preference'}}],dispositions:[],questions:[]});
 const r=await(service as any).extractMemoryCandidates(t.store.listSessionTurns('s'),'unused',focus);
 expect(compile).toHaveBeenCalledTimes(2);expect(r.candidates).toHaveLength(1);expect(r.extractionAudit.uncovered).toEqual([]);expect(r.extractionAudit.repairAttempted).toBe(true);
});
it('unrecovered omissions stay incomplete after one repair rather than claiming success or retrying forever',async()=>{
 const t=fixture(),focus='以后语音聊天时，请一直使用中文。';t.store.appendTurn('s','user',focus);const service=t.service();
 const compile=vi.spyOn(service as any,'compileSourceClaims').mockResolvedValue({claims:[],dispositions:[],questions:[]});
 const r=await(service as any).extractMemoryCandidates(t.store.listSessionTurns('s'),'unused',focus);
 expect(compile).toHaveBeenCalledTimes(2);expect(r.rejected).toBeGreaterThan(0);expect(r.extractionAudit.uncovered).toEqual([focus]);expect(t.cards.size).toBe(0);
});
it('a source rejection resolved by the bounded repair stays in audit history rather than failing a covered write',async()=>{
 const t=fixture(),focus='请记住，我喜欢蓝色书签。';t.store.appendTurn('s','user',focus);const service=t.service();
 const rejected={index:0,reason:'首次只引用保存壳，缺少具体对象',candidate:{memory:'用户喜欢蓝色书签。',kind:'preference',semantics:sem}};
 const fixed={memory:'用户喜欢蓝色书签。',kind:'preference',evidence:[focus],semantics:sem};
 vi.spyOn(service as any,'compileSourceClaims').mockResolvedValueOnce({claims:[],dispositions:[],questions:[],rejectedClaims:[rejected]})
  .mockResolvedValueOnce({claims:[fixed],dispositions:[],questions:[]});
 const r=await(service as any).extractMemoryCandidates(t.store.listSessionTurns('s'),'unused',focus);
 expect(r.candidates).toHaveLength(1);expect(r.rejected).toBe(0);expect(r.issues).toEqual([]);
 expect(r.extractionAudit).toMatchObject({repairAttempted:true,uncovered:[],initialClaimRejections:[rejected]});
});
it('a rejection that remains after repair is still retryable and an uncovered source cannot be waived',async()=>{
 const t=fixture(),focus='请记住，我喜欢蓝色书签。';t.store.appendTurn('s','user',focus);const service=t.service();
 const compile=vi.spyOn(service as any,'compileSourceClaims').mockResolvedValue({claims:[],dispositions:[],questions:[],rejectedClaims:[{index:0,reason:'对象仍不明确'}]});
 const r=await(service as any).extractMemoryCandidates(t.store.listSessionTurns('s'),'unused',focus);
 expect(compile).toHaveBeenCalledTimes(2);expect(r.rejected).toBeGreaterThan(0);expect(r.extractionAudit.uncovered).toEqual([focus]);
 expect(r.issues).toContainEqual(expect.objectContaining({code:'source_claim_rejected',retryable:true}));expect(t.cards.size).toBe(0);
});
it.each([undefined,{memory:'用户喜欢红色书签。',kind:'preference',semantics:sem}])('does not clear an initial rejection with unknown or different identity: %s',async(candidate)=>{
 const t=fixture(),focus='请记住，我喜欢蓝色书签。';t.store.appendTurn('s','user',focus);const service=t.service();
 const rejected={index:0,reason:'需要准确来源',...(candidate?{candidate}:{})};
 vi.spyOn(service as any,'compileSourceClaims').mockResolvedValueOnce({claims:[],dispositions:[],questions:[],rejectedClaims:[rejected]})
  .mockResolvedValueOnce({claims:[{memory:'用户喜欢蓝色书签。',kind:'preference',evidence:[focus],semantics:sem}],dispositions:[],questions:[]});
 const r=await(service as any).extractMemoryCandidates(t.store.listSessionTurns('s'),'unused',focus);
 expect(r.extractionAudit.uncovered).toEqual([]);expect(r.rejected).toBe(1);
 expect(r.issues).toContainEqual(expect.objectContaining({code:'source_claim_rejected',retryable:true}));
});
it('persists resolved extraction history in the scoped write receipt without making it a memory fact',async()=>{
 const t=fixture(),focus='请记住，我喜欢蓝色书签。';t.store.appendTurn('s','user',focus);const service=t.service();
 const fixed={memory:'用户喜欢蓝色书签。',kind:'preference',evidence:[focus],semantics:sem};
 const rejected={index:0,reason:'首次引证不完整',candidate:{memory:fixed.memory,kind:fixed.kind,semantics:sem}};
 vi.spyOn(service as any,'compileSourceClaims').mockResolvedValueOnce({claims:[],dispositions:[],questions:[],rejectedClaims:[rejected]})
  .mockResolvedValueOnce({claims:[fixed],dispositions:[],questions:[]});
 const receipt=await service.ensureTurnMemory({sessionId:'s',responseId:'repaired-audit',userText:focus});
 expect(receipt).toMatchObject({written:1,failed:0,rejected:0});
 const saved=JSON.parse(t.store.getState('mem0.turn-write.v1.repaired-audit')!);
 expect(saved.attemptAudits[0]).toMatchObject({attempt:1,audit:{initialClaimRejections:[rejected]}});
 expect(saved.receipt.extractionAudit).toEqual(receipt.extractionAudit);
 expect(JSON.stringify(readLedger(t.store).records)).not.toContain('首次引证不完整');
});
it('transient distress cannot be silently compiled into a durable personality',async()=>{
 const t=fixture(),focus='我最近一直失眠。';t.store.appendTurn('s','user',focus);const service=t.service();
 vi.spyOn(service as any,'compileSourceClaims').mockResolvedValue({claims:[{memory:'用户最近失眠。',kind:'fact',evidence:[focus],semantics:{...sem,category:'current_concern'}}],dispositions:[],questions:[]});
 const r=await(service as any).extractMemoryCandidates(t.store.listSessionTurns('s'),'unused',focus);
 expect(r.candidates[0].semantics.lifecycle).toBe('active');
});
it('ordinary topic overlap never injects an old pending question into the conversation',async()=>{
 const t=fixture();t.store.setState('mem0.source-questions.v1',JSON.stringify([{status:'pending',question:'你喜欢什么动物？',reason:'旧动物喜好缺来源',input:{ids:['held']}}]));
 t.store.appendTurn('s','user','我们聊聊动物吧。');const before=t.store.getState('mem0.source-questions.v1');
 const result=await t.service().prepareMemoryTurn({sessionId:'s',responseId:'topic-overlap',userText:'我们聊聊动物吧。'});
 expect(result.systemContext||'').not.toContain('你喜欢什么动物');expect(result.feedback).toBeUndefined();expect(t.store.getState('mem0.source-questions.v1')).toBe(before);
});
it('adopted expression content and distinct authors survive actual SQLite readback and restart',async()=>{
 const t=fixture(),advice='回答先给结论，再给必要的理由。',adopt='把这些表达要求存进记忆里。';
 t.store.appendTurn('s','assistant',advice);t.store.appendTurn('s','user',adopt);const turns=t.store.listSessionTurns('s');
 const claim={memory:'回答先给结论，再给必要的理由。',kind:'preference',evidence:[adopt],semantics:{...sem,category:'communication_preference'},contextEvidence:[{turnId:turns[0].id,role:'assistant',quote:advice}]};
 t.complete.mockImplementation(async()=>({provider:'deepseek',text:JSON.stringify({claims:[claim],dispositions:[],questions:[]})}) as never);
 const receipt=await t.service().rememberTurn(adopt,'',turns);
 expect(receipt.written).toBe(1);const id=receipt.cardIds[0];t.reopen();
 const record=readLedger(t.store).records[id];expect(record.memory).toContain('先给结论');expect(record.sources.map(s=>s.role)).toEqual(['user']);
 expect(record.metadata.contextEvidence).toEqual(claim.contextEvidence);expect((record.metadata.contextTurns as any[])[0].role).toBe('assistant');
 expect((await t.service().queryMemory('回答的表达要求')).sources.some(s=>s.id===id)).toBe(true);
});
it('an omitted explicit save stays retryable without requiring the user to repeat the fact',async()=>{
 const t=fixture(),focus='请记住，我在海岸大学学习。';t.store.appendTurn('s','user',focus);const service=t.service();
 const compile=vi.spyOn(service as any,'compileSourceClaims').mockResolvedValue({claims:[],dispositions:[],questions:[]});
 const first=await service.prepareMemoryTurn({sessionId:'s',responseId:'incomplete',userText:focus});
 expect(first.receipt?.failed).toBeGreaterThan(0);expect(first.feedback).not.toMatch(/请.*(?:重说|完整说|确认)/u);
 compile.mockResolvedValue({claims:[{memory:'用户在海岸大学学习。',kind:'fact',evidence:[focus],semantics:sem}],dispositions:[],questions:[]});
 t.store.appendTurn('s','assistant',first.feedback!);t.store.appendTurn('s','user','再试一次');
 const next=await service.prepareMemoryTurn({sessionId:'s',responseId:'retry-incomplete',userText:'再试一次'});
 expect(next.receipt?.written).toBe(1);expect(readLedger(t.store).records[next.receipt!.cardIds[0]].sources.some(s=>s.original===focus)).toBe(true);
});
it('identical wording for events on different dates cannot reuse an old write receipt',async()=>{
 const t=fixture(),body='用户参加陶艺体验。',oldMetadata={...sem,category:'event',sessionId:'s1',sources:[{turnId:1,sessionId:'s1',role:'user',quote:body,original:body,sourceVersion:1,at:'2026-10-01T00:00:00Z'}]};
 const old=deriveRecord('event',body,'fact',oldMetadata),ledger=readLedger(t.store);appendRecord(ledger,old);t.store.setState(LEDGER_KEY,JSON.stringify(ledger));
 t.cards.set(old.id,{id:old.id,memory:body,metadata:oldMetadata});const fingerprint=createMemoryFingerprint(body);
 t.store.setState('mem0.card.verified.v1.'+fingerprint,JSON.stringify({id:old.id,fingerprint}));
 const incoming={...sem,category:'event',sessionId:'s2',sources:[{...oldMetadata.sources[0],turnId:2,sessionId:'s2',at:'2026-10-31T00:00:00Z'}]};
 expect(await(t.service() as any).appliedScopeMatches(fingerprint,incoming,body)).toBe(false);
});
it('post-add recovery binds this scoped write when the backend returns no ID and an old exact-text row first',async()=>{
 const t=fixture(),body='用户参加陶艺体验。',source=(id:number,session:string,at:string)=>({turnId:id,sessionId:session,role:'user',quote:body,original:body,sourceVersion:1,at});
 const fingerprint=createMemoryFingerprint(body),old={...sem,category:'event',sessionId:'s1',fingerprint,sources:[source(1,'s1','2026-10-01T00:00:00Z')]};
 t.cards.set('old-event',{id:'old-event',memory:body,metadata:old});
 t.backend.add.mockImplementation(async(memory:string,{metadata}:any)=>{t.cards.set('new-event',{id:'new-event',memory,metadata});return{results:[]}});
 expect(await(t.service() as any).addWithFingerprint(body,{...sem,category:'event',sessionId:'s2',sources:[source(2,'s2','2026-10-31T00:00:00Z')]})).toBe(true);
 expect(JSON.parse(t.store.getState('mem0.card.verified.v1.'+fingerprint)!).id).toBe('new-event');
});
it('full evidence does not hide a second dropped save object and excerpts can cover a concrete object',async()=>{
 const t=fixture(),focus='请记住，我喜欢绿茶，也喜欢蓝莓。';t.store.appendTurn('s','user',focus);const service=t.service();
 const claim=(memory:string,evidence:string[])=>({memory,kind:'preference',evidence,semantics:{...sem,category:'stable_fact'}});
 const compile=vi.spyOn(service as any,'compileSourceClaims').mockResolvedValueOnce({claims:[claim('用户喜欢绿茶。',[focus])],dispositions:[],questions:[]})
  .mockResolvedValueOnce({claims:[claim('用户喜欢蓝莓。',['也喜欢蓝莓。'])],dispositions:[],questions:[]});
 const r=await(service as any).extractMemoryCandidates(t.store.listSessionTurns('s'),'unused',focus);
 expect(compile).toHaveBeenCalledTimes(2);expect(r.candidates).toHaveLength(2);expect(r.extractionAudit.uncovered).toEqual([]);
});
it('a reconciliation outage defers the write instead of accumulating another possibly duplicate card',async()=>{
 const t=fixture(),oldText='用户研究北宋历史。',quote='我研究古代历史。';t.store.appendTurn('s','user',quote);const turns=t.store.listSessionTurns('s');
 const old=deriveRecord('old-research',oldText,'fact',{...sem,sources:[{turnId:99,role:'user',quote:'我研究北宋历史。',original:'我研究北宋历史。',sourceVersion:1}]});
 const ledger=readLedger(t.store);appendRecord(ledger,old);t.store.setState(LEDGER_KEY,JSON.stringify(ledger));
 const projection={id:old.id,memory:old.memory,metadata:old.metadata};t.cards.set(old.id,projection);t.backend.search.mockResolvedValue({results:[projection]} as never);
 await expect((t.service() as any).reconcileAndWriteLocked({kind:'fact',title:'研究领域',content:'用户研究古代历史。'},
  {...sem,semanticReviewed:true,evidence:[quote],contextTurns:turns})).rejects.toThrow();
 expect(t.backend.add).not.toHaveBeenCalled();expect(Object.keys(readLedger(t.store).records)).toEqual([old.id]);
});
it('an unrelated yes cannot revive an old pending save that was never just asked about',async()=>{
 const t=fixture();t.store.setState('mem0.clarification.v1.s',JSON.stringify([{id:'old',original:'记住这个',turns:[],receipt:{status:'rejected',written:0,existing:0,rejected:1,failed:0,cardIds:[],reasons:[]}}]));
 t.store.appendTurn('s','assistant','这首歌的节奏很轻快。');t.store.appendTurn('s','user','对');const before=t.store.getState('mem0.clarification.v1.s');
 const result=await t.service().prepareMemoryTurn({sessionId:'s',responseId:'unrelated-yes',userText:'对'});
 expect(result.feedback).toBeUndefined();expect(t.complete).not.toHaveBeenCalled();expect(t.store.getState('mem0.clarification.v1.s')).toBe(before);
});
it('a legacy text fingerprint cannot equate negative and positive measurements or certify opposite evidence',async()=>{
 const t=fixture(),service=t.service(),negative='## 温度\n\n用户测试温度为-20度。',positive='## 温度\n\n用户测试温度为20度。';
 expect(createMemoryFingerprint(negative)).toBe(createMemoryFingerprint(positive));
 expect(await(service as any).addWithFingerprint(negative,{...sem})).toBe(true);
 await expect((service as any).supplementEvidence('new-0',{...sem,sourceCompilationVerified:true,verifiedClaimMemory:positive})).rejects.toThrow();
 expect(await(service as any).addWithFingerprint(positive,{...sem})).toBe(true);expect(t.cards.size).toBe(2);
});
it('event ID punctuation is preserved in the exact post-add recovery identity',async()=>{
 const t=fixture(),service=t.service(),body='用户参加陶艺体验。';
 expect(await(service as any).addWithFingerprint(body,{...sem,category:'event',eventId:'visit-1'})).toBe(true);
 t.backend.add.mockImplementation(async(memory:string,{metadata}:any)=>{t.cards.set('second-event',{id:'second-event',memory,metadata});return{results:[]}});
 expect(await(service as any).addWithFingerprint(body,{...sem,category:'event',eventId:'visit1'})).toBe(true);
 expect(JSON.parse(t.store.getState('mem0.card.verified.v1.'+createMemoryFingerprint(body))!).id).toBe('second-event');
});
