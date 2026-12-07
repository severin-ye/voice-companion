import { defaultPromptText } from "../../shared/prompt-runtime.js";
import { createHash } from 'node:crypto';
import { parseMemoryCardText } from './cards.js';
import type { DreamTurn } from './dream-evidence.js';
import { sourcesFor, type MemoryRecord, type MemorySource } from './evidence.js';
import { parseSourceCompilation, type SourceClaim, type SourceCompilation } from './source-compiler.js';
import type { MemoryKind } from './types.js';

const GROUPING_CONTRACT = defaultPromptText("memory.grouping-contract");

export const CONSOLIDATION_GROUPING_SYSTEM = defaultPromptText("memory.grouping", {GROUPING_CONTRACT: GROUPING_CONTRACT});
export const CONSOLIDATION_GROUPING_REVIEW_SYSTEM = defaultPromptText("memory.grouping-review", {GROUPING_CONTRACT: GROUPING_CONTRACT});

export type ConsolidationFact = {id:string; memory:string; sources:MemorySource[]; semantics:Record<string,unknown>};
export type ConsolidationCard = {
 title:string; content:string; kind:MemoryKind; claimIndexes:number[];
 facts:ConsolidationFact[]; metadata:Record<string,unknown>;
};

function object(value:unknown, label:string):Record<string,unknown> {
 if(!value || typeof value!=='object' || Array.isArray(value)) throw new Error(`${label}必须为对象`);
 return value as Record<string,unknown>;
}
function onlyKeys(value:Record<string,unknown>, allowed:string[]):void {
 if(Object.keys(value).some(key=>!allowed.includes(key))) throw new Error('综合分组包含未经允许的字段，模型只能提供标题与claimIndexes');
}
/** Canonical serialization avoids property order, evidence order and grouping affecting lineage. */
function canonical(value:unknown):string {
 if(Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
 if(value && typeof value==='object') return `{${Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
 return JSON.stringify(value) ?? 'null';
}
function uniqueSources(sources:MemorySource[]):MemorySource[] {
 return [...new Map(sources.map(source=>[canonical(source),structuredClone(source)])).values()];
}
function factFor(claim:SourceClaim, turns:DreamTurn[]):ConsolidationFact {
 const userSources=sourcesFor(claim.evidence,turns);
 // parseSourceCompilation has verified story scope, adoption order and played prefix.
 // Keep assistant context as assistant evidence, never relabel it as user testimony.
 const contextSources:MemorySource[]=(claim.contextEvidence || []).flatMap(ref=>turns
  .filter(turn=>turn.id===ref.turnId && turn.role==='assistant' && turn.content.includes(ref.quote))
  .map(turn=>({turnId:ref.turnId,sessionId:turn.sessionId,role:'assistant' as const,quote:ref.quote,original:turn.content,sourceVersion:turn.sourceVersion||1,at:turn.createdAt})));
 const sources=uniqueSources([...userSources,...contextSources]);
 if(!userSources.length || claim.evidence.some(quote=>!userSources.some(source=>source.quote===quote))) throw new Error('综合事实缺少精确用户来源');
 const semantics=structuredClone(claim.semantics);
 const id='fact:'+createHash('sha256').update(canonical([claim.kind,claim.memory,semantics,sources.map(canonical).sort()])).digest('hex');
 return {id,memory:claim.memory,sources,semantics};
}
function scalarScope(claim:SourceClaim):string {
 // All compiler-approved attributes are scalar. Missing is intentionally distinct
 // from an explicit value: inheriting a neighbour's time/event is not safe.
 return canonical([claim.kind,claim.semantics]);
}
function meaningBoundaries(claim:SourceClaim):string {
 const text=[parseMemoryCardText(claim.memory).content,...claim.evidence,...(claim.contextEvidence||[]).map(ref=>ref.quote)].join('\n');
 const sorted=(values:string[])=>[...new Set(values)].sort();
 const numbers=sorted(text.match(/\d+(?:[.:：]\d+)*|[〇零一二两三四五六七八九十百千万]+/gu)||[]);
 const negative=/(?:不|没|未|无|别|禁止|取消|拒绝)/u.test(text);
 const conditions=sorted(text.match(/(?:只有|除非|如果|假如|假设|当)[^。！？!?，,\n]{1,60}|(?:直到|之前|之后|以前|以后|目前|曾经|过去|现在)[^。！？!?，,\n]{0,40}/gu)||[]);
 return canonical([numbers,negative,conditions]);
}

/** Deterministic composition only. The caller owns independent model review and authority writes. */
export function buildConsolidationCards(compilation:SourceCompilation, turns:DreamTurn[], targets:MemoryRecord[], proposal:unknown):{cards:ConsolidationCard[];questions:string[]} {
 // Reuse the existing compiler boundary instead of duplicating its source parser.
 // This validates complete/unique dispositions even when passed an in-memory object.
 const verified=parseSourceCompilation(JSON.stringify(compilation),turns,targets.map(target=>target.id),undefined,targets);
 const root=object(proposal,'综合分组');onlyKeys(root,['groups']);
 if(!Array.isArray(root.groups)) throw new Error('综合分组必须包含groups数组');
 const seen=new Set<number>();
 const cards:ConsolidationCard[]=root.groups.map(item=>{
  const group=object(item,'综合组');onlyKeys(group,['title','claimIndexes']);
  if(typeof group.title!=='string' || !group.title.trim() || group.title.length>48 || /[\r\n]/u.test(group.title)) throw new Error('综合标题必须为1至48字且不能换行');
  if(!Array.isArray(group.claimIndexes) || group.claimIndexes.length<1 || group.claimIndexes.length>4) throw new Error('每个综合组必须包含1至4条事实');
  const indexes=group.claimIndexes.map(value=>{
   if(typeof value!=='number' || !Number.isInteger(value) || value<0 || value>=verified.claims.length || seen.has(value)) throw new Error('每条claim必须恰好一次，索引不得遗漏、重复或外来');
   seen.add(value);return value;
  });
  const claims=indexes.map(index=>verified.claims[index]);
  if(claims.some(claim=>scalarScope(claim)!==scalarScope(claims[0]))) throw new Error('综合事实的主体、世界、时间或标量语义范围不兼容，请分别分组');
  // Compare every fact to the same exact boundary, not transitive lexical neighbours.
  if(claims.some(claim=>meaningBoundaries(claim)!==meaningBoundaries(claims[0]))) throw new Error('综合事实的数字、否定或条件边界不同，请分别分组');
  const content=claims.map(claim=>parseMemoryCardText(claim.memory).content).join('\n\n');
  if(!content || content.length>2000) throw new Error('综合正文必须为1至2000字');
  const facts=claims.map(claim=>factFor(claim,turns));
  const sessionIds=[...new Set(facts.flatMap(fact=>fact.sources.map(source=>source.sessionId)))];
  if(claims[0].semantics.lifecycle==='session'&&(sessionIds.length!==1||!sessionIds[0]))throw new Error('会话内事实必须保留唯一实际来源会话，不能跨会话强并');
  const metadata:Record<string,unknown>={...structuredClone(claims[0].semantics),evidenceStatus:claims[0].semantics.evidenceStatus || 'direct',sources:uniqueSources(facts.flatMap(fact=>fact.sources)),consolidationSchemaVersion:1,consolidationFacts:structuredClone(facts)};
  if(claims[0].semantics.lifecycle==='session')metadata.sessionId=sessionIds[0];
  return {title:group.title.trim(),content,kind:claims[0].kind,claimIndexes:indexes,facts,metadata};
 });
 if(seen.size!==verified.claims.length) throw new Error('综合分组遗漏claim，每条必须恰好一次');
 const questions=[...new Set(verified.questions.map(item=>item.question))];
 return {cards,questions};
}
