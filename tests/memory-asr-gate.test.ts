import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {createHash} from 'node:crypto';import {gzipSync} from 'node:zlib';
import {ConversationStore} from '../server/store.js';import {SumoerMemory} from '../server/memory.js';
import {persistRecognitionEvidence} from '../server/asr-evidence.js';import {hydrateMemoryTurns} from '../server/memory/asr-source-policy.js';
const clean:Array<()=>void>=[];afterEach(()=>{for(const f of clean.splice(0))f();});
function fixture(){const dir=mkdtempSync(join(tmpdir(),'sumoer-asr-gate-'));const store=new ConversationStore(join(dir,'data.db'));clean.push(()=>{store.close();rmSync(dir,{recursive:true,force:true});});const backend={add:vi.fn(),update:vi.fn(),get:vi.fn(),getAll:vi.fn(async()=>({results:[]})),search:vi.fn(async()=>({results:[]}))};const complete=vi.fn();const service=new SumoerMemory(store,'unused',{}, {memory:backend as any,completeChat:complete});return {store,backend,service,complete};}
function pending(t:ReturnType<typeof fixture>,text='我在森汀学院学习。'){t.store.appendTurn('s','user',text,undefined,undefined,'r');const turn=t.store.listSessionTurns('s').at(-1)!;const pcm=Buffer.from('synthetic-voice');persistRecognitionEvidence(t.store,turn,{id:'review-'+turn.id,sessionId:'s',rawText:text,status:'pending',spans:[{text:'森汀学院',kind:'name'}],secondText:text,audioSha256:createHash('sha256').update(pcm).digest('hex'),audioGzipBase64:gzipSync(pcm).toString('base64'),reasons:['unconfirmed_name'],createdAt:new Date().toISOString()});return turn;}
const card={title:'就读学校',content:'用户在森汀学院学习。',kind:'fact' as const};
it('persisted pending survives two agreeing recognitions and forged cached metadata',async()=>{const t=fixture();const turn=pending(t);const result=await (t.service as any).reconcileAndWrite(card,{source:'dream',contextTurns:[{...turn,recognition:{id:'forged',status:'clear'}}],evidence:[turn.content],semanticReviewed:true});expect(result).toBe('rejected');expect(t.backend.add).not.toHaveBeenCalled();expect(t.backend.update).not.toHaveBeenCalled();expect(t.store.listSessionTurns('s')[0].content).toBe(turn.content);});
it('ordinary pending voice keeps uncertainty backstage without a question, feedback or factual write',async()=>{const t=fixture();const turn=pending(t);const reply=await t.service.prepareMemoryTurn({sessionId:'s',responseId:'r',userText:turn.content});expect(reply.receipt).toBeUndefined();expect(reply.feedback).toBeUndefined();expect(t.store.getState('mem0.asr-clarification.v1.r')).toBeUndefined();expect(reply.systemContext).toContain('不要');expect(t.complete).not.toHaveBeenCalled();expect(t.backend.add).not.toHaveBeenCalled();});
it('explicit saving with conflicting recognized values retains originals without a forced question or false receipt',async()=>{const t=fixture();const pcm=Buffer.from('critical-value');const text='记住我的门牌是十八号。';t.store.appendVoiceTurn('s',text,'first',{id:'v-first',sessionId:'s',rawText:text,secondText:'记住我的门牌是八十号。',status:'pending',spans:[{text:'十八',kind:'number'}],reasons:['recognition_disagreement'],audioSha256:createHash('sha256').update(pcm).digest('hex'),audioGzipBase64:gzipSync(pcm).toString('base64'),createdAt:new Date().toISOString()});const reply=await t.service.prepareMemoryTurn({sessionId:'s',responseId:'first',userText:text});expect(reply.feedback).not.toMatch(/[？?]/u);expect(reply.receipt).toMatchObject({written:0,rejected:1});expect(t.store.listSessionTurns('s')[0].content).toBe(text);expect(t.backend.add).not.toHaveBeenCalled();expect(t.complete).not.toHaveBeenCalled();});
it('a previously extracted dream candidate is checked again before application',async()=>{const t=fixture();const turn=pending(t);const turns=hydrateMemoryTurns(t.store,[turn]);const digest=createHash('sha256').update(JSON.stringify(turns)).digest('hex');t.store.setState('mem0.dream.segment.v4.s.0.'+digest,JSON.stringify({candidates:[{memory:card.title+'\n\n'+card.content,kind:'fact',evidence:[turn.content],semantics:{sourceCompilationVerified:true}}],rejected:0}));const result=await t.service.dreamSessionReceipt('s',[turn]);expect(result.written).toBe(0);expect(result.rejected).toBe(1);expect(t.complete).not.toHaveBeenCalled();expect(t.backend.add).not.toHaveBeenCalled();});
it('direct evidence supplementation refuses pending canonical sources',async()=>{const t=fixture();const turn=pending(t);await expect((t.service as any).supplementEvidence('old',{sources:[{turnId:turn.id,sessionId:'s',role:'user',original:turn.content,quote:turn.content}]})).rejects.toThrow(/待确认/);expect(t.backend.update).not.toHaveBeenCalled();});
it('ordinary observation and durable queued mutation replay cannot promote pending raw facts',async()=>{const t=fixture();const turn=pending(t);expect(await t.service.ensureTurnMemory({sessionId:'s',responseId:'r',userText:turn.content})).toMatchObject({written:0,rejected:1,failed:0});t.store.setState('mem0.mutation.index.v2',JSON.stringify(['cached']));t.store.setState('mem0.mutation.v2.cached',JSON.stringify({status:'pending',attempts:0,card,metadata:{source:'dream',evidence:[turn.content],contextTurns:[turn],semanticReviewed:true}}));await t.service.resumePendingMemoryMutations();expect(t.backend.add).not.toHaveBeenCalled();expect(t.complete).not.toHaveBeenCalled();});

it('a short spelling answer cannot inherit hidden facts from pending speech or its assistant paraphrase',async()=>{
 const t=fixture();const original=pending(t);t.store.appendTurn('s','assistant','你在森汀学院学习，这个学校怎么写？');t.store.appendTurn('s','user','正确写作森汀学院。');t.complete.mockResolvedValue({provider:'deepseek',text:JSON.stringify({claims:[],dispositions:[],questions:[]})});
 await (t.service as any).compileSourceClaims(t.store.listSessionTurns('s'),[],'正确写作森汀学院。');
 expect(t.complete).toHaveBeenCalled();for(const [input] of t.complete.mock.calls){expect(input.user).not.toContain('我在森汀学院学习');expect(input.user).not.toContain('你在森汀学院学习');}
 expect(t.store.listSessionTurns('s')[0].content).toBe(original.content);
});

it('explicit rule extraction cannot bypass a pending source',async()=>{const t=fixture();const turn=pending(t,'记住以后提到森汀学院时都先向我核对名字。');const result=await t.service.rememberExplicitInstruction(turn.content,'s',[turn],true);expect(result.receipt).toMatchObject({written:0,rejected:1});expect(t.complete).not.toHaveBeenCalled();expect(t.backend.add).not.toHaveBeenCalled();});
it('an all-pending dream keeps a review receipt without embedding or model calls',async()=>{const t=fixture();const turn=pending(t);const receipt=await t.service.dreamSessionReceipt('s',[turn]);expect(receipt).toMatchObject({written:0,rejected:1,failed:0});expect(t.backend.search).not.toHaveBeenCalled();expect(t.complete).not.toHaveBeenCalled();});


it('recovers the start of an ongoing topic at a dream boundary and reuses the decision after restart',async()=>{
 const t=fixture();
 const texts=Array.from({length:30},(_,i)=>i===8?'我给你留了一份图鉴。':i===24?'还是刚才那份图鉴，封面是青绿色的。':`我们讨论这项工艺的细节，第${i}项。`);
 for(const text of texts)t.store.appendTurn('s','user',text);
 const turns=t.store.listSessionTurns('s');
 const sources:number[][]=[];
 t.complete.mockImplementation(async(input:any)=>{
   const stage=input.usageStage;
   if(stage==='memory.dream-boundary')return {text:JSON.stringify({topicStart:8})};
   if(stage==='memory.source-extract')sources.push(JSON.parse(input.user).contextTurns.map((row:any)=>row.id));
   return {text:JSON.stringify({claims:[],dispositions:[],questions:[]})};
 });
 await t.service.dreamSessionReceipt('s',turns);
 expect(sources).toHaveLength(2);
 expect(sources[1][0]).toBe(turns[8].id);
 expect(sources[1].at(-1)).toBe(turns.at(-1)!.id);
 const calls=t.complete.mock.calls.length;
 const restarted=new SumoerMemory(t.store,'unused',{}, {memory:t.backend as any,completeChat:t.complete});
 await restarted.dreamSessionReceipt('s',turns);
 expect(t.complete.mock.calls.length).toBe(calls);
});
