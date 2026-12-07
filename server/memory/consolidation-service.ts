import { promptText } from "../../shared/prompt-runtime.js";
import {createHash,randomUUID} from 'node:crypto';
import type {ConversationStore,NewMemoryReconciliationLog} from '../store.js';
import {appendRecord,deriveRecord,commitLedger,readLedger,type MemoryRecord,type MemoryLedger} from './evidence.js';
import {withdrawConsolidatedSources} from './consolidation-withdrawal.js';
import {parseMemoryCardText,serializeMemoryCardText,createMemoryFingerprint} from './cards.js';
import type {DreamTurn} from './dream-evidence.js';
import {withUsageContext} from '../usage.js';
import {constrainMaintenanceCompilation,type SourceCompilation} from './source-compiler.js';
import {buildConsolidationCards,CONSOLIDATION_GROUPING_SYSTEM,CONSOLIDATION_GROUPING_REVIEW_SYSTEM,type ConsolidationCard} from './consolidation-evidence.js';
import {MemoryConsolidationRunner} from './consolidation.js';

type Backend={get:(id:string)=>Promise<any>;getAll:(options:any)=>Promise<any>;add:(text:string,options:any)=>Promise<any>;update:(id:string,options:any)=>Promise<any>;delete:(id:string)=>Promise<any>};
type Host={store:ConversationStore;backend:Backend;withBarrier:<T>(fn:()=>Promise<T>)=>Promise<T>;busy:()=>boolean;policyRevision:()=>string;
 planSourceRepair:(input:{ids:string[];sessionIds:string[];purpose?:'target-maintenance'})=>Promise<{id:string;turns:DreamTurn[];compilation:SourceCompilation}>;
 complete:(system:string,user:string)=>Promise<string>;allowed:(card:ConsolidationCard,metadata:Record<string,unknown>)=>Promise<boolean>;
 sourcesCurrent:(turns:DreamTurn[],bases:MemoryRecord[])=>boolean;related?:(record:MemoryRecord)=>Promise<string[]>};
type Receipt={operationId:string;appliedRecordIds:string[];heldRecordIds:string[];held:number;questions:string[];projectionPending:number;projectionErrors:number};
type Plan={boundaryVersion?:2;id:string;policyRevision:string;sourcePlanId:string;turns:DreamTurn[];compilation:SourceCompilation;bases:MemoryRecord[];cards:ConsolidationCard[];questions:string[];
 state:'prepared'|'committed'|'projected'|'undone';cardIds:string[];afterVersions:Record<string,number>;pending:string[];errors:Record<string,string>;receipt?:Receipt;undoId?:string};
const PREFIX='memory.consolidation.operation.v1.';
const OUTBOX='memory.consolidation.outbox.v1';
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function parse(raw:string):unknown {const s=raw.trim().replace(/^```(?:json)?\s*/u,'').replace(/\s*```$/u,'');return JSON.parse(s);}
const manual=(r:MemoryRecord)=>r.metadata.source==='manual-edit'||r.metadata.userMaintained===true;

/** Plans do not change authority. A short SQLite transaction publishes the entire operation. */
export class DeepMemoryConsolidation {
 private runner:MemoryConsolidationRunner;
 constructor(private readonly host:Host){
  this.runner=new MemoryConsolidationRunner({store:host.store,records:()=>Object.values(readLedger(host.store).records),policyRevision:host.policyRevision,busy:host.busy,
   related:host.related,review:records=>this.review(records),apply:id=>this.apply(id)});
 }
 status(){return this.runner.status();}
 async runBatch(options:{maxGroups?:number;maxRecords?:number;retryFailed?:boolean}={}){await this.recover();return this.runner.runBatch(options);}
 private save(plan:Plan){this.host.store.setState(PREFIX+plan.id,JSON.stringify(plan));}
 private load(id:string):Plan{if(!/^[a-f0-9]{64}$/u.test(id))throw Error('整理操作编号无效');const raw=this.host.store.getState(PREFIX+id);if(!raw)throw Error('整理操作不存在');return JSON.parse(raw);}
 private assertNotWithdrawn(records:Array<Pick<MemoryRecord,'memory'|'subject'|'world'|'sources'>>){
  const withdrawn=Object.values(readLedger(this.host.store).records).filter(r=>r.status==='retracted');
  for(const record of records){
   if(this.host.store.getState('mem0.card.deleted.v1.'+createMemoryFingerprint(record.memory)))throw Error('用户已删除该记忆，禁止用整理或撤销复活');
   if(withdrawn.some(old=>old.subject===record.subject&&old.world===record.world&&record.sources.some(next=>old.sources.some(s=>s.turnId===next.turnId&&s.sessionId===next.sessionId))))throw Error('相关原话已有用户撤回记录，禁止用整理或撤销复活');
  }
 }
 private assertFresh(plan:Plan){
  if(this.host.busy())throw Error('当前有活动通话，暂不应用全库整理');
  if(plan.boundaryVersion!==2)throw Error('旧整理方案保留但不可自动应用，请按新目标边界重新规划');
  if(plan.policyRevision!==this.host.policyRevision())throw Error('记忆规则或用户设定版本已变化，旧整理方案未应用');
  const ledger=readLedger(this.host.store);
  for(const base of plan.bases)if(!ledger.records[base.id]||hash(ledger.records[base.id])!==hash(base)||['retracted','superseded'].includes(ledger.records[base.id].status))throw Error('记忆在规划后已修改、撤回或版本变化，旧整理方案未应用');
  if(plan.bases.some(base=>base.kind==='rule'))throw Error('记忆处理规则只检查保留，不能通过旧整理方案自动改写');
  if(!this.host.sourcesCurrent(plan.turns,plan.bases))throw Error('原话来源或来源版本已变化，旧整理方案未应用');
  this.assertNotWithdrawn(plan.cards.map(card=>({memory:serializeMemoryCardText(card),subject:card.metadata.subject as MemoryRecord['subject'],world:card.metadata.world as MemoryRecord['world'],sources:card.facts.flatMap(f=>f.sources)})));
 }
 async review(records:MemoryRecord[]):Promise<{kind:'unchanged'|'prepared'|'needs_confirmation';planId?:string;reason?:string;questions?:string[]}>{
  if(this.host.busy())throw Error('当前有活动通话，暂停全库来源审核');
  const bases=structuredClone(records);
  if(!bases.length)return{kind:'unchanged',reason:'没有待整理目标'};
  if(bases.every(base=>base.kind==='rule'))return{kind:'unchanged',reason:'记忆处理规则保持原样，只检查完整性'};
  if(bases.some(base=>base.kind==='rule'))throw Error('记忆处理规则不能与普通事实混合整理');
  const source=await this.host.planSourceRepair({ids:bases.map(r=>r.id),sessionIds:[],purpose:'target-maintenance'});
  source.compilation=constrainMaintenanceCompilation(source.compilation,bases);
  const input={claims:source.compilation.claims,dispositions:source.compilation.dispositions,targets:bases.map(r=>({id:r.id,memory:r.memory})),contextTurns:source.turns};
  let proposal:unknown={groups:[]};
  if(source.compilation.claims.length){
   const draft=await withUsageContext({stage:'memory.group'},()=>this.host.complete(promptText("memory.grouping", { "GROUPING_CONTRACT": promptText("memory.grouping-contract") }),JSON.stringify(input)));
   // A separate model call must review the full grouping, not merely say allow.
   proposal=parse(await withUsageContext({stage:'memory.group-verify'},()=>this.host.complete(promptText("memory.grouping-review", { "GROUPING_CONTRACT": promptText("memory.grouping-contract") }),JSON.stringify({...input,proposal:parse(draft)}))));
  }
  const built=buildConsolidationCards(source.compilation,source.turns,bases,proposal);
  // User-maintained wording remains an owned entry. Absorb exact duplicates only.
  for(const base of bases.filter(manual)){
   const d=source.compilation.dispositions.find(d=>d.id===base.id)!;
   const card=built.cards.find(c=>d.claimIndexes.some(index=>c.claimIndexes.includes(index)));
   if(d.verdict!=='supported'||!card||parseMemoryCardText(base.memory).content!==card.content)return{kind:'needs_confirmation',reason:'相关组包含用户手改内容，保留原件，不自动改写',questions:['这组记忆包含你手动维护的正文，是否需要合并由你决定。']};
   card.title=parseMemoryCardText(base.memory).title;
  }
  // A source review is an operation receipt, not a new fact version.
  if(bases.length===1&&built.cards.length===1&&source.compilation.dispositions.every(d=>d.verdict==='supported'&&!d.question)&&!built.questions.length){
   const base=bases[0],card=built.cards[0];
   const candidate=deriveRecord(base.id,serializeMemoryCardText(card),card.kind,{...base.metadata,...card.metadata,status:base.status},base);
   const fields=['memory','kind','subject','world','category','priority','evidenceStatus','lifecycle','status','sources','validFrom','validTo','reviewAfter','eventId','commitmentState','progress'] as const;
   if(fields.every(key=>JSON.stringify(candidate[key])===JSON.stringify(base[key])))return{kind:'unchanged',reason:'目标正文、来源及语义没有变化；原记录日期和版本保持不变'};
  }
  const policyRevision=this.host.policyRevision();
  const questions=[...new Set([...built.questions,...source.compilation.dispositions.flatMap(d=>d.question?[d.question]:[])])];
  if(!built.cards.length&&source.compilation.dispositions.every(d=>d.verdict==='supported'&&bases.find(r=>r.id===d.id)?.kind==='rule'))return{kind:'unchanged',reason:'有效记忆规则保持原样'};
  const id=hash({sourcePlanId:source.id,policyRevision,bases,cards:built.cards,questions});
  if(!this.host.store.getState(PREFIX+id))this.save({boundaryVersion:2,id,policyRevision,sourcePlanId:source.id,turns:source.turns,compilation:source.compilation,bases,cards:built.cards,questions,state:'prepared',cardIds:[],afterVersions:{},pending:[],errors:{}});
  return{kind:'prepared',planId:id,reason:'原话已独立复核，综合正文由已验证命题组成',questions};
 }
 private outbox(){return JSON.parse(this.host.store.getState(OUTBOX)||'[]') as string[];}
 private logs(plan:Plan,ledger:MemoryLedger,action:string,bases=plan.bases):NewMemoryReconciliationLog[]{
  const view=(r:MemoryRecord)=>({id:r.id,...parseMemoryCardText(r.memory),kind:r.kind,status:r.status,version:r.version,sources:r.sources});
  return Object.keys(plan.afterVersions).map(target=>{
   const before=bases.find(r=>r.id===target),after=ledger.records[target],card=parseMemoryCardText(after.memory);
   return{runId:plan.id,candidateFingerprint:createMemoryFingerprint(after.memory),candidateKind:after.kind,candidateTitle:card.title,candidateContent:card.content,
    matchedMemories:bases.map(view),decision:after.status==='superseded'?'supersede':before?'merge':'add',targetMemoryId:target,
    reason:`全库整理${action}：权威版本已提交；搜索投影进度见整理回执。${after.status==='candidate'?'来源仍需确认，原件保留。':''}`,
    before:before?view(before):undefined,after:view(after),resultMemoryId:target,status:'applied'};
  });
 }
 private receipt(plan:Plan):Receipt{
  const held=plan.compilation.dispositions.filter(d=>d.verdict==='uncertain'||Boolean(d.question)).map(d=>d.id);
  return{operationId:plan.id,appliedRecordIds:Object.keys(plan.afterVersions),heldRecordIds:held,held:held.length,questions:plan.questions,projectionPending:plan.pending.length,projectionErrors:Object.keys(plan.errors).length};
 }
 async apply(id:string):Promise<Receipt>{
  let plan=this.load(id);
  if(plan.state==='undone')return plan.receipt!;
  if(plan.state==='prepared'){
   // Stage additional projection IDs only when splitting produces more cards than
   // reusable originals. Staged entries are excluded from recall/list until committed.
   await this.host.withBarrier(async()=>{
    plan=this.load(id);if(plan.state!=='prepared')return;
    this.assertFresh(plan);
    const unused=new Set(plan.bases.map(r=>r.id));
    for(let i=0;i<plan.cards.length;i++){
     if(plan.cardIds[i]){unused.delete(plan.cardIds[i]);continue;}
     const card=plan.cards[i];
     const owners=plan.compilation.dispositions.filter(d=>d.claimIndexes.some(x=>card.claimIndexes.includes(x))).map(d=>plan.bases.find(r=>r.id===d.id)!).filter(Boolean);
     const ranked=owners.filter(r=>{
      const disposition=plan.compilation.dispositions.find(d=>d.id===r.id)!;
      return unused.has(r.id)&&['supported','replace'].includes(disposition.verdict)&&!disposition.question&&disposition.claimIndexes.every(index=>card.claimIndexes.includes(index));
     }).sort((a,b)=>Number(manual(b))-Number(manual(a))||Number(b.evidenceStatus==='confirmed')-Number(a.evidenceStatus==='confirmed')||a.recordedAt.localeCompare(b.recordedAt)||a.id.localeCompare(b.id));
     const selected=ranked[0]?.id;
     if(selected){plan.cardIds[i]=selected;unused.delete(selected);this.save(plan);continue;}
     const staged=await this.host.backend.getAll({topK:1000,filters:{user_id:'severin',agent_id:'sumoer',consolidationPlanId:id,consolidationCardIndex:i}});
     const found=(staged.results||[]).find((r:any)=>r.metadata?.consolidationPlanId===id&&r.metadata?.consolidationCardIndex===i);
     if(found){plan.cardIds[i]=found.id;this.save(plan);continue;}
     const result=await this.host.backend.add(serializeMemoryCardText(card),{userId:'severin',agentId:'sumoer',infer:false,metadata:{status:'candidate',evidenceStatus:'inferred',kind:card.kind,consolidationStaged:true,consolidationPlanId:id,consolidationCardIndex:i}});
     const next=result.results?.[0]?.id;if(!next)throw Error('暂存综合卡缺少实际投影ID，未提交权威记忆');plan.cardIds[i]=next;this.save(plan);
    }
   });
   // Existing rule checks may involve a model; do them outside the write barrier.
   for(const card of plan.cards)if(!await this.host.allowed(card,card.metadata))throw Error('既有记忆规则拒绝本次综合，原件保留');
   await this.host.withBarrier(async()=>{
    plan=this.load(id);if(plan.state!=='prepared')return;
    this.assertFresh(plan);
    const ledger=readLedger(this.host.store),now=new Date().toISOString();
    for(let i=0;i<plan.cards.length;i++){
     const card=plan.cards[i],target=plan.cardIds[i];
     const owners=plan.compilation.dispositions.filter(d=>d.claimIndexes.some(x=>card.claimIndexes.includes(x))).map(d=>d.id);
     const previous=ledger.records[target];
     const facts=card.facts.map((fact,index)=>{
      const claimIndex=card.claimIndexes[index];
      const direct=plan.compilation.dispositions.filter(d=>d.claimIndexes.includes(claimIndex)).map(d=>d.id);
      const priorOrigins=direct.flatMap(owner=>Array.isArray(ledger.records[owner].metadata.consolidationFacts)
       ? (ledger.records[owner].metadata.consolidationFacts as Array<{sources:Array<{turnId:unknown;sessionId?:string;quote:string}>;originRecordIds?:string[]}>).filter(old=>old.sources.some(s=>fact.sources.some(next=>s.turnId===next.turnId&&s.sessionId===next.sessionId&&s.quote===next.quote))).flatMap(old=>old.originRecordIds||[]):[]);
      return{...fact,originRecordIds:[...new Set([...direct,...priorOrigins])]};
     });
     const metadata={...previous?.metadata,...card.metadata,source:'dream-consolidation',status:'current',sources:card.metadata.sources,
      consolidationFacts:facts,
      userMaintained:previous?manual(previous):false,derivedFromIds:owners,consolidationPlanId:id,consolidationStaged:false,
      appliedFingerprints:[...new Set(owners.flatMap(owner=>[createMemoryFingerprint(ledger.records[owner].memory),...(Array.isArray(ledger.records[owner].metadata.appliedFingerprints)?ledger.records[owner].metadata.appliedFingerprints as string[]:[])]))]};
     delete (metadata as Record<string,unknown>).sourceRepairPlan;
     const record=deriveRecord(target,serializeMemoryCardText(card),card.kind,metadata,previous);
     appendRecord(ledger,record);plan.afterVersions[target]=ledger.records[target].version;
    }
    for(const base of plan.bases){
     if(plan.cardIds.includes(base.id))continue;
     const d=plan.compilation.dispositions.find(d=>d.id===base.id)!;
     if(base.kind==='rule'&&d.verdict==='supported'&&!d.claimIndexes.length)continue;
     const held=d.verdict==='uncertain'||Boolean(d.question);
     const replacements=plan.cards.flatMap((c,i)=>c.claimIndexes.some(x=>d.claimIndexes.includes(x))?[plan.cardIds[i]]:[]);
     appendRecord(ledger,{...base,status:held?'candidate':'superseded',evidenceStatus:held?'conflicted':base.evidenceStatus,recordedAt:now,
      metadata:{...base.metadata,status:held?'candidate':'historical',consolidationPlanId:id,replacedByIds:replacements,sourceRepairReason:d.reason,...(d.question?{sourceRepairQuestion:d.question}:{})}});
     plan.afterVersions[base.id]=ledger.records[base.id].version;
    }
    plan.pending=Object.keys(plan.afterVersions);plan.state='committed';plan.receipt=this.receipt(plan);
    const queue:any[]=JSON.parse(this.host.store.getState('mem0.source-questions.v1')||'[]');
    for(const q of queue)if(q.status==='pending'&&q.consolidationOperationId&&q.consolidationOperationId!==id&&q.input?.ids?.every((target:string)=>plan.bases.some(b=>b.id===target))){q.status='superseded';q.supersededByPlan=plan.sourcePlanId;}
    const sourceRaw=this.host.store.getState('mem0.source-plan.v1.'+plan.sourcePlanId);
    const sourceInput=sourceRaw?JSON.parse(sourceRaw).input:{ids:plan.bases.map(b=>b.id),sessionIds:[]};
    for(const question of plan.questions)if(!queue.some(q=>q.status==='pending'&&q.question===question))queue.push({question,reason:'全库整理中仍有缺少来源的命题',status:'pending',planId:plan.sourcePlanId,consolidationOperationId:id,input:sourceInput});
    commitLedger(this.host.store, ledger, [{key:PREFIX+id,value:JSON.stringify(plan)},
     {key:OUTBOX,value:JSON.stringify([...new Set([...this.outbox(),id])])},{key:'mem0.source-questions.v1',value:JSON.stringify(queue)}],this.logs(plan,ledger,'合并/重审'));
   });
  }
  await this.project(id);
  return this.load(id).receipt!;
 }
 private async project(id:string){
  if(this.host.busy())return;
  await this.host.withBarrier(async()=>{
   const plan=this.load(id);if(!['committed','projected','undone'].includes(plan.state))return;
   for(const target of [...plan.pending]){
    if(this.host.busy())break;
    const record=readLedger(this.host.store).records[target];
    if(!record){plan.errors[target]='权威记录缺失，未猜测重建';this.save(plan);continue;}
    // Later edits own the target now. Never replay the earlier body over them.
    if(record.version!==plan.afterVersions[target]){plan.pending=plan.pending.filter(x=>x!==target);delete plan.errors[target];this.save(plan);continue;}
    try{
     const actual=await this.host.backend.get(target);
     const expectedStatus=record.status==='superseded'?'historical':record.status;
     if(record.status==='retracted')await this.host.backend.delete(target);
     else if(actual?.memory!==record.memory||actual.metadata?.consolidationPlanId!==id||actual.metadata?.status!==expectedStatus||actual.metadata?.consolidationVersion!==record.version){
      const {metadata: _metadata,...fields}=record;
      await this.host.backend.update(target,{text:record.memory,metadata:{...record.metadata,...fields,status:expectedStatus,consolidationStaged:false,consolidationPlanId:id,consolidationVersion:record.version}});
     }
     const checked=await this.host.backend.get(target);
     if(record.status!=='retracted'&&(!checked||checked.memory!==record.memory||checked.metadata?.consolidationVersion!==record.version||checked.metadata?.status!==expectedStatus))throw Error('投影回读未匹配本次权威版本');
     plan.pending=plan.pending.filter(x=>x!==target);delete plan.errors[target];
    }catch(error){plan.errors[target]=error instanceof Error?error.message:String(error);}
    plan.receipt=this.receipt(plan);this.save(plan);
   }
   if(!plan.pending.length&&plan.state!=='undone')plan.state='projected';
   plan.receipt=this.receipt(plan);
   this.host.store.setStatesAtomic([{key:PREFIX+id,value:JSON.stringify(plan)},{key:OUTBOX,value:JSON.stringify(plan.pending.length?this.outbox():this.outbox().filter(x=>x!==id))}]);
  });
 }
 async recover(){for(const id of this.outbox()){if(this.host.busy())break;await this.project(id);}}
 /** Caller holds the normal writer barrier. Include the deletion itself in this commit. */
 commitWithdrawal(withdrawn:MemoryRecord,ledger:MemoryLedger):void {
  const affected=withdrawConsolidatedSources(withdrawn,Object.values(ledger.records));
  if(!affected.length){commitLedger(this.host.store, ledger);return;}
  const id=hash({withdrawn:withdrawn.id,version:ledger.records[withdrawn.id]?.version,affected:affected.map(r=>r.id)});
  const before=affected.map(r=>structuredClone(ledger.records[r.id]));const afterVersions:Record<string,number>={};
  for(const record of affected){appendRecord(ledger,{...record,metadata:{...record.metadata,consolidationPlanId:id}});afterVersions[record.id]=ledger.records[record.id].version;}
  const plan:Plan={id,policyRevision:this.host.policyRevision(),sourcePlanId:'source-withdrawal',turns:[],compilation:{claims:[],dispositions:[],questions:[]},bases:before,cards:[],questions:[],state:'committed',cardIds:[],afterVersions,pending:Object.keys(afterVersions),errors:{}};
  plan.receipt=this.receipt(plan);
  commitLedger(this.host.store, ledger, [{key:PREFIX+id,value:JSON.stringify(plan)},{key:OUTBOX,value:JSON.stringify([...new Set([...this.outbox(),id])])}],this.logs(plan,ledger,'来源撤回重算'));
 }
 async undo(id:string){
  await this.host.withBarrier(async()=>{
   const plan=this.load(id);if(plan.state==='undone')return;if(!['committed','projected'].includes(plan.state))throw Error('该整理尚未提交，不能撤销');
   if(plan.sourcePlanId==='source-withdrawal')throw Error('用户撤回的依据不能通过撤销整理自动恢复');
   if(plan.sourcePlanId==='protected-rule-recovery')throw Error('规则保护更正不能撤销为自动降级状态');
   if(plan.policyRevision!==this.host.policyRevision())throw Error('整理后记忆规则或用户设定版本变化，不能直接撤销');
   if(this.host.busy())throw Error('当前有活动通话，暂不撤销整理');
   const ledger=readLedger(this.host.store);
   for(const [target,version] of Object.entries(plan.afterVersions))if(ledger.records[target]?.version!==version)throw Error('整理后已有修改或版本变化，不能覆盖后续内容');
   if(!this.host.sourcesCurrent(plan.turns,plan.bases))throw Error('原话来源已变化，不能撤销恢复旧事实');
   this.assertNotWithdrawn(plan.bases);
   const beforeUndo=Object.keys(plan.afterVersions).map(target=>structuredClone(ledger.records[target]));
   const undoId=randomUUID();
   for(const target of Object.keys(plan.afterVersions)){
    const before=plan.bases.find(r=>r.id===target);
    appendRecord(ledger,before?{...before,recordedAt:new Date().toISOString(),metadata:{...before.metadata,consolidationUndoId:undoId}}:
     {...ledger.records[target],status:'retracted',recordedAt:new Date().toISOString(),metadata:{...ledger.records[target].metadata,consolidationUndoId:undoId}});
    plan.afterVersions[target]=ledger.records[target].version;
   }
   plan.state='undone';plan.undoId=undoId;plan.pending=Object.keys(plan.afterVersions);plan.errors={};plan.receipt=this.receipt(plan);
   commitLedger(this.host.store, ledger, [{key:PREFIX+id,value:JSON.stringify(plan)},{key:OUTBOX,value:JSON.stringify([...new Set([...this.outbox(),id])])}],this.logs(plan,ledger,'撤销',beforeUndo));
  });
  await this.project(id);return this.load(id).receipt!;
 }
}
