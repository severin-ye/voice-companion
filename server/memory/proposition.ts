import { parseMemoryCardText } from './cards.js';

export type MemoryPropositionItem = { memory: string; metadata?: Record<string, unknown> };

/**
 * Project derived-record defaults back to assertion semantics without mutating
 * storage. Pass the complete record (or {...record.metadata,...record}) so its
 * nested metadata can distinguish explicit validity/events from source defaults.
 * Bare metadata has no such proof: its dates and event IDs always remain intact.
 */
export function propositionMetadata(input: Record<string, unknown>): Record<string, unknown> {
  const nested = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
    ? input.metadata as Record<string, unknown> : undefined;
  const fullRecord = nested && typeof input.id === 'string' && typeof input.memory === 'string' && Array.isArray(input.sources);
  const result = {...(fullRecord ? nested : {}),...input};
  delete result.metadata;
  if (!['stable_fact','communication_preference'].includes(String(result.category)) || result.lifecycle !== 'durable' || result.historical === true) return result;
  const sessionId = result.sessionId;
  if (fullRecord) {
    const sources=input.sources as Array<Record<string,unknown>>;
    const origins=nested.semanticScopeOrigins as Record<string,unknown>|undefined;
    const automatic=['conversation','dream','dream-consolidation','source-repair'].includes(String(nested.source));
    const text=[input.memory,...sources.map(source=>source.original||source.quote||'')].join('\n');
    const explicitValidity=/(?:从|自).{0,16}(?:起|开始)|起始|生效|有效|截至|截止|改为|改读|转学|目前|现在|曾经|之前|过去|以前|去年|明年|\d{4}年|\d{1,2}月/u.test(text);
    const sourceDefault=automatic&&!explicitValidity;
    // Old automatic writers also serialized source timestamps as validFrom.
    // Equivalent SQL/ISO wall-time spellings remain acquisition evidence; manual
    // edits and text expressing validity/changes keep their explicit boundaries.
    const timestamp=(value:unknown)=>typeof value==='string'?value.replace(' ','T').replace(/(?:\.0+)?Z$/u,''):value;
    const sourceSecond=(value:unknown)=>typeof value==='string'?String(timestamp(value)).replace(/\.\d+(?:Z)?$/u,''):value;
    if ((nested.validFrom === undefined||origins?.validFrom==='source-acquisition'||sourceDefault) && result.validFrom !== undefined
      && sources.some(source=>timestamp(result.validFrom)===timestamp(source.at)||sourceDefault&&sourceSecond(result.validFrom)===sourceSecond(source.at))) delete result.validFrom;
    if ((nested.eventId === undefined||origins?.eventId==='source-session'||sourceDefault) && result.eventId !== undefined && (result.eventId === sessionId||sources.some(source=>result.eventId===source.sessionId))) delete result.eventId;
  }
  // Durable stable facts are not session-scoped. The source session remains in
  // the provenance; lifecycle=session and all plan/event boundaries stay intact.
  delete result.sessionId;
  return result;
}

/** Exact assertion normalization, deliberately preserving negation, signs and time. */
function assertion(memory: string): string {
  return parseMemoryCardText(memory).content.normalize('NFKC').trim()
    .replace(/\s+/gu, ' ').replace(/[。.]$/u, '')
    .replace(/^用户(?:自述|表示|提到)(?:其|自己的)/u, '用户的')
    .replace(/^用户(?:自述|表示|提到)[:：]?/u, '用户')
    .replace(/^用户说(?:其|自己的)/u, '用户的')
    .replace(/^用户说[:：]/u, '用户');
}

/** A narrow grammar proves these school predicates equivalent; arbitrary similarity cannot. */
function schoolAssertion(text: string): string | undefined {
  const value = '([^，,。！？!?；;：:\\s]+(?:大学|学院))';
  const patterns = [
    new RegExp('^用户的大学(?:是|为)' + value + '$', 'u'),
    new RegExp('^用户就读于?' + value + '$', 'u'),
    new RegExp('^用户在' + value + '就读$', 'u'),
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && !/(?:不|未|没|曾|以前|过去|计划|准备|打算|希望|如果|将来|明年|去年)/u.test(match[1])) return match[1];
  }
  return undefined;
}

/**
 * A positive result is a bounded equivalence proof, not a similarity judgment.
 * Unknown paraphrases return false for the existing semantic reconciliation path.
 * Source/turn identity and titles never establish proposition identity. Candidate
 * and evidence status are intentionally excluded: they describe reliability,
 * whereas historical state, scope, event progress and validity are boundaries.
 */
function exactMemoryProposition(a: MemoryPropositionItem, b: MemoryPropositionItem): boolean {
  const left = propositionMetadata(a.metadata || {}), right = propositionMetadata(b.metadata || {});
  for (const [field, fallback] of [['subject','user'],['world','real']] as const) {
    if ((left[field] ?? fallback) !== (right[field] ?? fallback)) return false;
  }
  for (const field of ['category','lifecycle','sessionId','eventId','commitmentState','progress','validFrom','validTo','historical']) {
    if ((left[field] ?? '') !== (right[field] ?? '')) return false;
  }
  const historicalStatus = (m: Record<string, unknown>) => ['historical','superseded','retracted'].includes(String(m.status)) ? m.status : '';
  if (historicalStatus(left) !== historicalStatus(right)) return false;
  const x = assertion(a.memory), y = assertion(b.memory);
  if (!x || !y) return false;
  if (x === y) return true;
  const school = schoolAssertion(x);
  return school !== undefined && school === schoolAssertion(y);
}


export type PropositionComparison = {relation:'equivalent'|'shared_core'|'distinct';core?:string;unsupportedSide?:'left'|'right'};

/** Shared core is NOT equivalence: the added name qualifier has no source proof.
 * It may reduce duplicate recall, but must never authorize a write or upgrade. */
export function compareMemoryPropositions(a:MemoryPropositionItem,b:MemoryPropositionItem):PropositionComparison {
 if(exactMemoryProposition(a,b))return {relation:'equivalent'};
 const x=schoolAssertion(assertion(a.memory)),y=schoolAssertion(assertion(b.memory));
 if(!x||!y||x===y)return {relation:'distinct'};
 const shorter=x.length<y.length?x:y,longer=x.length<y.length?y:x;
 if(!longer.endsWith(shorter)||longer.length-shorter.length>8||/[\p{N}+−-]/u.test(longer.slice(0,-shorter.length)))return {relation:'distinct'};
 if([a,b].some(item=>item.metadata?.userMaintained===true||['manual','owner'].includes(String(item.metadata?.source))))return {relation:'distinct'};
 // Reuse every semantic boundary, including manual validity, plans and events.
 if(!exactMemoryProposition({...a,memory:'用户的大学是'+shorter},{...b,memory:'用户的大学是'+shorter}))return {relation:'distinct'};
 const sources=(item:MemoryPropositionItem):Array<Record<string,unknown>>=>Array.isArray(item.metadata?.sources)?item.metadata.sources:[];
 for(const left of sources(a))for(const right of sources(b)){
  if(left.role!=='user'||right.role!=='user'||!left.original||left.original!==right.original
   ||left.turnId===undefined||left.turnId!==right.turnId||!left.sessionId||left.sessionId!==right.sessionId
   ||(left.sourceVersion??1)!==(right.sourceVersion??1))continue;
  // The full original must itself explicitly assert the exact unqualified school.
  const parts=String(left.original).split(/[，,。；;！？!?\n]/u);
  const explicit=parts.some(part=>schoolAssertion(part.trim().replace(/^我+(?:的)/u,'用户的'))===shorter);
  if(explicit)return {relation:'shared_core',core:'用户的大学是'+shorter,unsupportedSide:x.length>y.length?'left':'right'};
 }
 return {relation:'distinct'};
}

export function sameMemoryProposition(a:MemoryPropositionItem,b:MemoryPropositionItem):boolean {
 return compareMemoryPropositions(a,b).relation==='equivalent';
}


/** Atomic, source-grounded repair hint; never rewrites a stored record. A source
 * institution is kept complete. Prefix resemblance alone is not alias proof. */
export function institutionSourceProjection(item:MemoryPropositionItem):{memory:string;institution:string;unsupportedQualifier:string}|undefined {
 const stated=schoolAssertion(assertion(item.memory));
 if(!stated)return undefined;
 const metadata=propositionMetadata(item.metadata||{});
 if(metadata.userMaintained===true||['manual','owner'].includes(String(metadata.source)))return undefined;
 if((metadata.subject??'user')!=='user'||(metadata.world??'real')!=='real'
  ||metadata.category&&metadata.category!=='stable_fact'||metadata.lifecycle&&metadata.lifecycle!=='durable')return undefined;
 const sources=Array.isArray(metadata.sources)?metadata.sources as Array<Record<string,unknown>>:[];
 const names=new Set<string>();
 for(const source of sources){
  if(source.role!=='user'||source.turnId===undefined||!source.sessionId||typeof source.original!=='string')continue;
  for(const part of source.original.split(/[，,。；;！？!?\n]/u)){
   const name=schoolAssertion(part.trim().replace(/^我+的/u,'用户的'));
   if(name)names.add(name);
  }
 }
 if(names.has(stated))return undefined;
 const supported=[...names].filter(name=>stated.endsWith(name)&&stated.length>name.length&&stated.length-name.length<=8&&!/[\p{N}+−-]/u.test(stated.slice(0,-name.length)));
 if(supported.length!==1)return undefined;
 return {memory:'用户的大学是'+supported[0]+'。',institution:supported[0],unsupportedQualifier:stated.slice(0,-supported[0].length)};
}
