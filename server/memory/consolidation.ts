import { createHash, randomUUID } from 'node:crypto';
import { memorySemanticFingerprint, type MemoryRecord } from './evidence.js';
import {withUsageContext} from '../usage.js';

export const CONSOLIDATION_STATE_KEY = 'sumoer.memory-consolidation.v1';
type Review = {kind:'unchanged'|'prepared'|'needs_confirmation';planId?:string;reason?:string;questions?:string[]};
export type MemoryConsolidationDependencies = {
 store:{getState(key:string):string|undefined;setState(key:string,value:string):void};
 records:()=>MemoryRecord[];policyRevision:()=>string;busy:()=>boolean;
 related?:(record:MemoryRecord)=>Promise<string[]>;
 review:(records:MemoryRecord[])=>Promise<Review>;apply:(planId:string)=>Promise<unknown>;
};
type Outcome='pending'|'reviewed'|'applied'|'held'|'error'|'integrity';
type Ref={id:string;fingerprint:string;eligible:boolean;outcome:Outcome;groupId?:string;reused?:boolean;deepReviewed?:boolean;applied?:boolean};
type ItemState='reviewing'|'prepared'|'applying'|'unchanged'|'applied'|'held'|'error'|'stale'|'reused'|'integrity';
export type ConsolidationItem={id:string;recordIds:string[];fingerprints:string[];state:ItemState;reason?:string;questions?:string[];planId?:string;error?:string;phase?:'related'|'review'|'apply'|'integrity';projection?:unknown;projectionPending?:number;projectionErrors?:number;projectionErrorReasons?:string[];applied?:boolean;appliedRecordIds?:string[];heldRecordIds?:string[];deepReviewed?:boolean};
type Manifest={id:string;policyRevision:string;inputFingerprint:string;members:Ref[];items:ConsolidationItem[];paused:boolean};
type Saved={schemaVersion:1;generation?:Manifest;cache:Record<string,true>;groupCache:Record<string,true>;priorGenerations?:Array<{id:string;totalRecords:number;heldRecords:number;errorRecords:number}>};
export type MemoryConsolidationStatus={generationId:string|null;state:'idle'|'running'|'paused'|'completed';policyRevision:string;totalRecords:number;enumeratedRecords:number;eligibleRecords:number;integrityCheckedRecords:number;deepReviewedRecords:number;reusedRecords:number;appliedRecords:number;appliedOperations:number;heldRecords:number;errorRecords:number;pendingRecords:number;totalGroups:number;reviewedGroups:number;reusedGroups:number;appliedGroups:number;heldGroups:number;errorGroups:number;pendingGroups:number;projectionPending:number;projectionErrors:number;items:ConsolidationItem[]};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Include source text/version, lifecycle and all semantics, even if a caller forgot to bump version.
const fingerprint=memorySemanticFingerprint;
const eligible=(r:MemoryRecord)=>r.kind!=='rule'&&(r.status==='current'||r.status==='candidate');
const normalize=(text:string)=>text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
const grams=(text:string)=>{const chars=Array.from(normalize(text));return new Set(chars.slice(0,-1).map((c,i)=>c+chars[i+1]));};
const compatible=(a:MemoryRecord,b:MemoryRecord)=>a.subject===b.subject&&a.world===b.world&&a.kind===b.kind&&a.category===b.category;
const lexical=(a:MemoryRecord,b:MemoryRecord)=>{
 const x=normalize(a.memory),y=normalize(b.memory);if(x&&x===y)return true;
 const ag=grams(x),bg=grams(y);if(!ag.size||!bg.size)return false;
 let overlap=0;for(const g of ag)if(bg.has(g))overlap++;
 return overlap>=2&&overlap/Math.min(ag.size,bg.size)>=0.4;
};
const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
const bounded=(value:number|undefined,fallback:number)=>value===undefined?fallback:Number.isFinite(value)?Math.max(0,Math.floor(value)):fallback;
const integrityProblem=(r:MemoryRecord)=>!r.id||!Number.isInteger(r.version)||r.version<1||!Array.isArray(r.sources)?'历史记录的标识、版本或来源结构无效':r.sources.some(s=>!s||!Number.isInteger(s.sourceVersion)||s.sourceVersion<1||typeof s.original!=='string'||typeof s.quote!=='string'||!s.original.includes(s.quote))?'历史记录的来源版本或引文不完整':undefined;

/** Persistent bounded scheduler. The caller owns wakeups; this class never starts timers. */
export class MemoryConsolidationRunner {
 private saved:Saved;
 private running?:Promise<MemoryConsolidationStatus>;
 constructor(private readonly deps:MemoryConsolidationDependencies){
  const raw=deps.store.getState(CONSOLIDATION_STATE_KEY);
  this.saved=raw?JSON.parse(raw) as Saved:{schemaVersion:1,cache:{},groupCache:{}};
  if(this.saved.schemaVersion!==1||!this.saved.cache||!this.saved.groupCache)throw new Error('记忆整合断点无法读取，禁止覆盖');
  // A crash during review has no durable plan; an interrupted apply must reuse its durable plan.
  for(const item of this.saved.generation?.items||[]){
   if(item.state==='reviewing'){item.state='error';item.phase='review';item.error='来源审查中断，等待下个批次恢复';this.setOutcomes(item,'error');}
   if(item.state==='applying'){item.state='error';item.phase='apply';item.error='应用回执中断，等待同一方案恢复';this.setOutcomes(item,'error');}
  }
 }
 private persist(){this.deps.store.setState(CONSOLIDATION_STATE_KEY,JSON.stringify(this.saved));}
 private snapshot(){return structuredClone(this.deps.records());}
 private cacheKey(fp:string){return `${this.saved.generation!.policyRevision}:${fp}`;}
 private groupKey(fps:string[]){return digest([this.saved.generation!.policyRevision,[...fps].sort()]);}
 private setOutcomes(item:ConsolidationItem,outcome:Outcome){
  for(const member of this.saved.generation?.members||[])if(item.recordIds.includes(member.id)){
   member.outcome=outcome;member.groupId=item.id;
   if(item.deepReviewed)member.deepReviewed=true;if(item.applied)member.applied=true;
  }
 }
 private completed(g:Manifest){return g.members.every(m=>['integrity','reviewed','applied'].includes(m.outcome))&&!g.items.some(i=>i.state==='error'||i.state==='held');}
 private inputFingerprint(records:MemoryRecord[],policy:string){return digest([policy,records.map(r=>[r.id,fingerprint(r)]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))]);}
 private start(records:MemoryRecord[],policy:string,ids?:Set<string>){
  // Retain the complete old checkpoint, including failures and questions, before changing generations.
  if(this.saved.generation)this.deps.store.setState(CONSOLIDATION_STATE_KEY+'.generation.'+this.saved.generation.id,JSON.stringify(this.saved.generation));
  const members=records.filter(r=>!ids||ids.has(r.id)).sort((a,b)=>a.recordedAt.localeCompare(b.recordedAt)||a.id.localeCompare(b.id)).map(r=>({id:r.id,fingerprint:fingerprint(r),eligible:eligible(r),outcome:'pending' as const}));
  this.saved.generation={id:randomUUID(),policyRevision:policy,inputFingerprint:this.inputFingerprint(records,policy),members,items:[],paused:false};this.persist();
 }
 status():MemoryConsolidationStatus{
  const g=this.saved.generation,m=g?.members||[],items=g?.items||[],live=items.filter(i=>i.state!=='stale');
  const count=(outcome:Outcome)=>m.filter(x=>x.outcome===outcome).length;
  const active=live.filter(i=>['prepared','reviewing','applying'].includes(i.state));
  const unassigned=m.filter(x=>x.outcome==='pending'&&!active.some(i=>i.id===x.groupId)).length;
  return {
   generationId:g?.id||null,state:!g?(this.deps.busy()?'paused':'idle'):g.paused?'paused':this.completed(g)?'completed':'running',policyRevision:g?.policyRevision||this.deps.policyRevision(),
   totalRecords:m.length,enumeratedRecords:m.length,eligibleRecords:m.filter(x=>x.eligible).length,integrityCheckedRecords:count('integrity'),
   deepReviewedRecords:m.filter(x=>x.deepReviewed).length,reusedRecords:m.filter(x=>x.reused).length,
   appliedRecords:new Set(items.flatMap(i=>i.appliedRecordIds||[])).size,appliedOperations:items.filter(i=>i.applied).length,
   heldRecords:new Set(live.filter(i=>i.state==='held'||i.heldRecordIds?.length).flatMap(i=>i.heldRecordIds||i.recordIds)).size,errorRecords:count('error'),pendingRecords:count('pending'),
   totalGroups:live.length+unassigned,reviewedGroups:live.filter(i=>i.deepReviewed).length,reusedGroups:live.filter(i=>i.state==='reused').length,
   appliedGroups:live.filter(i=>i.applied).length,heldGroups:live.filter(i=>i.state==='held').length,errorGroups:live.filter(i=>i.state==='error').length,pendingGroups:unassigned+active.length,
   projectionPending:live.reduce((n,i)=>n+(i.projectionPending||0),0),projectionErrors:live.reduce((n,i)=>n+(i.projectionErrors||0),0),items:structuredClone(items),
  };
 }
 runBatch(options:{maxGroups?:number;maxRecords?:number;retryFailed?:boolean}={}):Promise<MemoryConsolidationStatus>{
  if(this.running)return this.running;
  const operation=this.run(options);this.running=operation;
  void operation.finally(()=>{if(this.running===operation)this.running=undefined;}).catch(()=>{});
  return operation;
 }
 private stale(item:ConsolidationItem,records:MemoryRecord[],reason:string){
  item.state='stale';item.reason=reason;delete item.error;
  for(const id of item.recordIds){const member=this.saved.generation!.members.find(m=>m.id===id);if(!member)continue;const current=records.find(r=>r.id===id);
   member.outcome='pending';member.deepReviewed=false;member.applied=false;member.reused=false;member.eligible=!!current&&eligible(current);delete member.groupId;if(current)member.fingerprint=fingerprint(current);
  }this.persist();
 }
 private fresh(item:ConsolidationItem,records:MemoryRecord[]){return this.deps.policyRevision()===this.saved.generation!.policyRevision&&item.recordIds.every((id,i)=>{const r=records.find(r=>r.id===id);return !!r&&eligible(r)&&fingerprint(r)===item.fingerprints[i];});}
 private fail(item:ConsolidationItem,error:unknown){item.state='error';item.error=errorText(error);this.setOutcomes(item,'error');this.persist();}
 private async process(item:ConsolidationItem,records:MemoryRecord[]){
  return withUsageContext({jobId:item.id},()=>this.processScoped(item,records));
 }
 private async processScoped(item:ConsolidationItem,records:MemoryRecord[]){
  const recoveringApply=!!item.planId&&item.phase==='apply';
  // Once apply was attempted, only the authority service can distinguish a stale plan from a committed receipt.
  if(!recoveringApply&&!this.fresh(item,records)){this.stale(item,records,'记录、来源或规则已变化，旧方案失效');return;}
  try{
   if(!item.planId){
    item.phase='review';item.state='reviewing';delete item.error;this.persist();
    const group=item.recordIds.map(id=>records.find(r=>r.id===id)!);
    const key=this.groupKey(item.fingerprints);
    if(this.saved.groupCache[key]||(group.length===1&&this.saved.cache[this.cacheKey(item.fingerprints[0])])){
     item.state='reused';item.deepReviewed=true;this.setOutcomes(item,'reviewed');
     for(const m of this.saved.generation!.members)if(item.recordIds.includes(m.id))m.reused=true;this.persist();return;
    }
    const review=await this.deps.review(structuredClone(group));
    if(!this.fresh(item,this.snapshot())){this.stale(item,this.snapshot(),'审查期间记录、来源或规则变化，未应用旧方案');return;}
    item.reason=review.reason;item.questions=review.questions;item.deepReviewed=true;
    if(review.kind==='needs_confirmation') {item.state='held';this.setOutcomes(item,'held');this.persist();return;}
    if(review.kind==='unchanged'){item.state='unchanged';this.saved.groupCache[key]=true;for(const fp of item.fingerprints)this.saved.cache[this.cacheKey(fp)]=true;this.setOutcomes(item,'reviewed');this.persist();return;}
    if(!review.planId)throw new Error('来源审查返回预备方案但缺少 planId');
    item.planId=review.planId;item.state='prepared';this.setOutcomes(item,'pending');this.persist();
   }
   if(this.deps.busy()){this.saved.generation!.paused=true;this.persist();return;}
   if(!recoveringApply&&!this.fresh(item,this.snapshot())){this.stale(item,this.snapshot(),'应用前记录、来源或规则变化，旧方案失效');return;}
   item.phase='apply';item.state='applying';delete item.error;this.persist();
   const receipt=await this.deps.apply(item.planId!);
   const result=receipt&&typeof receipt==='object'?receipt as Record<string,unknown>:{};
   const projection=result.projection&&typeof result.projection==='object'?result.projection as Record<string,unknown>:{};
   item.projection=result.projection;
   item.projectionPending=typeof result.projectionPending==='number'?result.projectionPending:typeof projection.pending==='number'?projection.pending:0;
   item.projectionErrors=Array.isArray(result.projectionErrors)?result.projectionErrors.length:typeof result.projectionErrors==='number'?result.projectionErrors:typeof projection.errors==='number'?projection.errors:Array.isArray(projection.errors)?projection.errors.length:0;
   item.projectionErrorReasons=Array.isArray(result.projectionErrors)?result.projectionErrors.map(errorText):Array.isArray(projection.errors)?projection.errors.map(errorText):undefined;
   item.questions=[...new Set([...(item.questions||[]),...(Array.isArray(result.questions)?result.questions.filter((q):q is string=>typeof q==='string'):[])])];
   item.appliedRecordIds=[...new Set([...(item.appliedRecordIds||[]),...(Array.isArray(result.appliedRecordIds)?result.appliedRecordIds.filter((id):id is string=>typeof id==='string'):[])])];
   // The authority receipt identifies our own writes. Advance only those fingerprints; external edits still invalidate work.
   if(item.appliedRecordIds.length&&!recoveringApply){
    const after=this.snapshot(),g=this.saved.generation!,changed=new Set(item.appliedRecordIds);
    for(const member of g.members){const current=after.find(r=>r.id===member.id);if(current&&changed.has(member.id)){member.fingerprint=fingerprint(current);member.eligible=eligible(current);}}
    for(const current of after)if(changed.has(current.id)&&eligible(current))this.saved.cache[this.cacheKey(fingerprint(current))]=true;
    g.inputFingerprint=digest([g.policyRevision,g.members.map(m=>[m.id,m.fingerprint]).sort((a,b)=>a[0].localeCompare(b[0]))]);
   }
   if(Array.isArray(result.heldRecordIds))item.heldRecordIds=result.heldRecordIds.filter((id):id is string=>typeof id==='string');
   item.applied=item.applied||item.appliedRecordIds.length>0;item.state=typeof result.held==='number'&&result.held>0||item.heldRecordIds?.length||item.questions.length>0?'held':'applied';
   if(item.projectionPending||item.projectionErrors){this.fail(item,new Error(`权威操作已有回执，投影尚未完成：${item.projectionErrorReasons?.join('；')||`${item.projectionPending} 待同步，${item.projectionErrors} 错误`}`));return;}
   this.setOutcomes(item,item.state==='held'?'held':'applied');
   if(item.state==='applied'){this.saved.groupCache[this.groupKey(item.fingerprints)]=true;for(const fp of item.fingerprints)this.saved.cache[this.cacheKey(fp)]=true;}this.persist();
  }catch(error){this.fail(item,error);}
 }
 private async run(options:{maxGroups?:number;maxRecords?:number;retryFailed?:boolean}):Promise<MemoryConsolidationStatus>{
  if(this.deps.busy()){if(this.saved.generation){this.saved.generation.paused=true;this.persist();}return {...this.status(),state:'paused'};}
  let records=this.snapshot();const policy=this.deps.policyRevision();let g=this.saved.generation;
  if(!g||this.completed(g)&&g.inputFingerprint!==this.inputFingerprint(records,policy))this.start(records,policy);
  else if(g.policyRevision!==policy)this.start(records,policy,new Set(g.members.map(m=>m.id)));
  else if(!g.members.some(m=>m.outcome==='pending')&&records.some(r=>!g!.members.some(m=>m.id===r.id))){
   // Coverage of this finite generation can finish while questions remain open.
   // Carry its unresolved evidence forward without starving newly arrived IDs.
   const previous=g,summary=this.status();
   (this.saved.priorGenerations ||= []).push({id:previous.id,totalRecords:summary.totalRecords,heldRecords:summary.heldRecords,errorRecords:summary.errorRecords});
   this.start(records,policy);
   for(const item of previous.items.filter(i=>i.state==='held'||i.state==='error')){
    if(!item.recordIds.every((id,i)=>records.some(r=>r.id===id&&fingerprint(r)===item.fingerprints[i])))continue;
    this.saved.generation!.items.push(structuredClone(item));this.setOutcomes(item,item.state==='held'?'held':'error');
   }
   this.persist();
  }
  g=this.saved.generation!;g.paused=false;
  const maxGroups=bounded(options.maxGroups,4),maxRecords=bounded(options.maxRecords,48);let usedGroups=0,usedRecords=0;
  // Previously terminal members whose sources changed are re-opened, but new IDs wait for the next generation.
  for(const m of g.members){const r=records.find(x=>x.id===m.id);if(r&&fingerprint(r)!==m.fingerprint){
   const old=g.items.find(x=>x.id===m.groupId);if(old?.planId&&old.phase==='apply'&&old.state==='error')continue;
   if(old)this.stale(old,records,'权威记录版本或来源已变化');else {m.fingerprint=fingerprint(r);m.outcome='pending';}
  }}
  // Capture retry IDs once: an error never hot-retries in the same batch.
  const retries=g.items.filter(i=>i.state==='prepared'||i.state==='error'&&(options.retryFailed||i.phase==='apply'&&Boolean(i.planId))).map(i=>i.id);
  const attempted=new Set<string>();
  while(usedGroups<maxGroups&&usedRecords<maxRecords){
   if(this.deps.busy()){g.paused=true;break;}
   records=this.snapshot();
   const seed=g.members.find(m=>m.outcome==='pending'&&!attempted.has(m.id)&&!g.items.some(i=>i.id===m.groupId&&i.state==='prepared'));
   if(!seed)break;attempted.add(seed.id);
   const record=records.find(r=>r.id===seed.id);
   if(!record||!eligible(record)){
    const item:ConsolidationItem={id:randomUUID(),recordIds:[seed.id],fingerprints:[seed.fingerprint],state:'integrity',phase:'integrity',reason:record?.kind==='rule'?'记忆处理规则只检查完整性，保留用户规则':record?'历史/撤回记录只检查完整性':'权威记录已不存在，保留枚举痕迹'};
    g.items.push(item);usedGroups++;usedRecords++;const problem=record?integrityProblem(record):'权威记录已不存在，无法核对历史完整性';
    if(problem)this.fail(item,new Error(problem));else this.setOutcomes(item,'integrity');this.persist();continue;
   }
   // Reuse per-record evidence before grouping; a new lexical neighbour is not new evidence.
   if(this.saved.cache[this.cacheKey(fingerprint(record))]){
    const item:ConsolidationItem={id:randomUUID(),recordIds:[seed.id],fingerprints:[fingerprint(record)],state:'reviewing',phase:'review'};
    g.items.push(item);seed.groupId=item.id;usedGroups++;usedRecords++;await this.process(item,records);continue;
   }
   let related:string[]=[];
   try{if(this.deps.related)related=await this.deps.related(structuredClone(record));}
   catch(error){const item:ConsolidationItem={id:randomUUID(),recordIds:[seed.id],fingerprints:[seed.fingerprint],state:'error',phase:'related'};g.items.push(item);this.fail(item,error);usedGroups++;usedRecords++;continue;}
   if(this.deps.busy()){g.paused=true;break;}
   const candidates=g.members.filter(m=>m.id!==seed.id&&m.outcome!=='error'&&m.outcome!=='held'&&m.outcome!=='integrity').map(m=>({m,r:records.find(r=>r.id===m.id)})).filter((x):x is {m:Ref;r:MemoryRecord}=>!!x.r&&eligible(x.r)&&compatible(record,x.r)&&(x.m.outcome==='pending'&&!this.saved.cache[this.cacheKey(fingerprint(x.r))]||normalize(record.memory)===normalize(x.r.memory))&&(related.includes(x.r.id)||lexical(record,x.r)));
   // Keep one previously reviewed bridge for overflow so a large connected component continues across batches.
   const limit=Math.min(12,maxRecords-usedRecords),bridge=candidates.find(c=>c.m.outcome!=='pending'),pending=candidates.filter(c=>c.m.outcome==='pending');
   const chosen=[{m:seed,r:record},...(bridge&&limit>1?[bridge]:[]),...pending].slice(0,limit);
   const item:ConsolidationItem={id:randomUUID(),recordIds:chosen.map(x=>x.r.id),fingerprints:chosen.map(x=>fingerprint(x.r)),state:'reviewing',phase:'review'};
   g.items.push(item);for(const x of chosen){attempted.add(x.m.id);x.m.fingerprint=fingerprint(x.r);x.m.groupId=item.id;}
   usedGroups++;usedRecords+=chosen.length;await this.process(item,records);
   if(g.paused)break;
  }
  // Pending old members always precede error retries, preventing one unavailable group from starving the ledger.
  for(const id of retries){
   if(usedGroups>=maxGroups||usedRecords>=maxRecords||g.paused)break;
   if(this.deps.busy()){g.paused=true;break;}
   const item=g.items.find(i=>i.id===id)!;if(!['error','prepared'].includes(item.state)||item.recordIds.some(x=>attempted.has(x)))continue;
   if(item.recordIds.length>maxRecords-usedRecords)continue;
   usedGroups++;usedRecords+=item.recordIds.length;item.recordIds.forEach(x=>attempted.add(x));
   if(item.phase==='integrity'||item.phase==='related'){item.state='stale';for(const m of g.members)if(item.recordIds.includes(m.id)){m.outcome='pending';delete m.groupId;}this.persist();continue;}
   await this.process(item,this.snapshot());
  }
  this.persist();return this.status();
 }
}
