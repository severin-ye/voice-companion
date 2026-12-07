import {createHash} from 'node:crypto';
import {parseMemoryCardText,serializeMemoryCardText} from './cards.js';
import type {MemoryRecord,MemorySource} from './evidence.js';
const same=(a:MemorySource,b:MemorySource)=>a.turnId===b.turnId&&a.sessionId===b.sessionId&&a.role===b.role&&a.sourceVersion===b.sourceVersion&&a.quote===b.quote;
/** Recompute only evidence-dependent facts; returns new records, never mutates history. */
export function withdrawConsolidatedSources(withdrawn:MemoryRecord,records:MemoryRecord[]):MemoryRecord[]{
 const changed:MemoryRecord[]=[];
 for(const record of records){
  if(record.id===withdrawn.id||record.status!=='current'||record.subject!==withdrawn.subject||record.world!==withdrawn.world||!Array.isArray(record.metadata.consolidationFacts))continue;
  const original=record.metadata.consolidationFacts as Array<{id:string;memory:string;sources:MemorySource[];semantics:Record<string,unknown>;originRecordIds?:string[]}>;
  if(!original.some(f=>f.sources.some(s=>withdrawn.sources.some(w=>same(w,s)))))continue;
  if(record.metadata.source==='manual-edit'||record.metadata.userMaintained===true){
   // A saved manual body supersedes its previous fact projection. Keep it intact.
   const next=structuredClone(record);next.metadata={...next.metadata,consolidationFacts:[],consolidationMappingInvalidated:true};changed.push(next);continue;
  }
  const facts=original.flatMap(f=>{
   const sources=f.sources.filter(s=>!withdrawn.sources.some(w=>same(w,s)));
   if(!sources.length)return[];
   // A compiler may need several clauses together. Only an exact repeated quote
   // in the same context can substitute without a new semantic source review.
   if(f.sources.some(old=>!sources.some(s=>s.sessionId===old.sessionId&&s.role===old.role&&s.quote===old.quote&&s.sourceVersion===old.sourceVersion)))return[];
   return[{...structuredClone(f),id:sources.length===f.sources.length?f.id:'fact:'+createHash('sha256').update(JSON.stringify([f.id,sources])).digest('hex'),sources,originRecordIds:f.originRecordIds?.filter(id=>id!==withdrawn.id)}];
  });
  const next=structuredClone(record);next.recordedAt=new Date().toISOString();
  const reason='相关原始依据已撤回，逐项重新计算有效来源';
  next.metadata={...next.metadata,consolidationFacts:facts,sourceWithdrawalIds:[...(Array.isArray(next.metadata.sourceWithdrawalIds)?next.metadata.sourceWithdrawalIds:[]),withdrawn.id],sourceRepairReason:reason};
  next.sources=[...new Map(facts.flatMap(f=>f.sources).map(s=>[JSON.stringify(s),s])).values()];
  next.metadata.sources=next.sources;
  if(!facts.length){next.status='candidate';next.evidenceStatus='conflicted';next.metadata.status='candidate';next.metadata.sourceRepairQuestion='相关依据已撤回，这条记忆还有哪些有效内容？';}
  else{next.memory=serializeMemoryCardText({title:parseMemoryCardText(record.memory).title,content:facts.map(f=>parseMemoryCardText(f.memory).content).join('\n')});}
  changed.push(next);
 }
 return changed;
}
