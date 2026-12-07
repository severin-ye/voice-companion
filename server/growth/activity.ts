import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

type Row = Record<string, unknown>;
const object = (x:unknown):Row => typeof x === 'object' && x && !Array.isArray(x) ? x as Row : {};
const array = (x:unknown):unknown[] => Array.isArray(x) ? x : [];
function parsed(x:unknown):unknown {
  if (typeof x !== 'string') return x;
  try { return JSON.parse(x); } catch { return undefined; }
}
const words = (value:unknown) => typeof value === 'string' ? value : '';
const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function card(x:unknown) {
  const c=object(x);
  return {id:words(c.id),title:words(c.title),content:words(c.content) || words(c.memory),
    version:typeof c.version==='number'||typeof c.version==='string'?c.version:null,status:words(c.status)};
}

export interface ActivityQuote {
  speaker:string; at:string; text:string; turnId:string; sessionId:string; evidence:boolean; recognitionStatus:'not_recorded'|'pending'|'clear'|'unknown';
}

/** Account-private read model. Only stored text and receipts are selected.
 * The preview can call this same reader on a verified read-only snapshot. */
export function readGrowthActivity(db:DatabaseSync, kind:'memory'|'growth', before=Number.MAX_SAFE_INTEGER, limit=12) {
  const take=Math.max(1,Math.min(40,limit));
  const token=Number.isSafeInteger(before)&&before>0?before:Number.MAX_SAFE_INTEGER;
  const turnById=db.prepare('SELECT id,session_id,role,content,created_at,recognition_json FROM turns WHERE id=?');
  function quotes(refs:unknown[], includeReply=true):ActivityQuote[] {
    const list:ActivityQuote[]=[];
    const seen=new Set<string>();
    function add(o:Row, evidence:boolean) {
      const id=String(o.turnId??'');
      const row=/^\d+$/.test(id) ? turnById.get(Number(id)) : undefined;
      const match = row && (!o.sessionId || row.session_id===o.sessionId) && (!o.role || row.role===o.role);
      const text=words(o.original)||words(o.content)||words(o.quote)||(match?String(row.content):'');
      if(!text || seen.has(id+'|'+text))return;
      seen.add(id+'|'+text);
      let recognitionStatus: ActivityQuote['recognitionStatus'] = 'not_recorded';
      if(match && row.recognition_json) {
        const evidenceRow = db.prepare('SELECT value FROM app_state WHERE key=?').get('memory.asr-evidence.v1.'+id);
        const review=object(object(parsed(evidenceRow?.value)).review);
        recognitionStatus = review.status === 'pending' || review.status === 'clear' ? review.status : 'unknown';
      }
      list.push({recognitionStatus,speaker:words(o.role)||(match?String(row.role):''),at:words(o.at)||(match?String(row.created_at):''),
        text,turnId:id,sessionId:words(o.sessionId)||(match?String(row.session_id):''),evidence});
    }
    for(const ref of refs)add(object(ref),true);
    if(includeReply && list.length && !list.some(q=>q.speaker==='assistant')){
      const first=list.find(q=>q.speaker==='user' && q.sessionId && /^\d+$/.test(q.turnId));
      if(first){
        const next=db.prepare('SELECT id,session_id,content,role,created_at FROM turns WHERE session_id=? AND id>? ORDER BY id LIMIT 1').get(first.sessionId,Number(first.turnId));
        if(next?.role==='assistant')add({turnId:next.id,sessionId:next.session_id,role:next.role,original:next.content,at:next.created_at},false);
      }
    }
    return list;
  }
  if(kind==='growth'){
    const exists=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='growth_ingestion_queue'").get();
    if(!exists)return {kind,items:[],next:null};
    const rows=db.prepare(`SELECT q.turn_id,q.user_turn_id,q.session_id,q.status,q.attempts,t.created_at,e.value
      FROM growth_ingestion_queue q JOIN turns t ON t.id=q.turn_id LEFT JOIN app_state e ON e.key='memory.growth.evaluation.v1.' || q.turn_id
      WHERE q.turn_id<? ORDER BY q.turn_id DESC LIMIT ?`).all(token,take);
    return {kind,next:rows.length===take?Number(rows.at(-1)!.turn_id):null,items:rows.map(r=>{
      const saved=object(parsed(r.value)), assessment=object(saved.assessment);
      const decisions=array(assessment.decisions).map(object);
      const persisted=db.prepare('SELECT id,body_json FROM growth_records WHERE idempotency_key LIKE ? ORDER BY sequence').all(String(r.turn_id)+'/'+words(assessment.inputFingerprint)+'/%');
      const stored=persisted.map(entry=>{const body=object(parsed(entry.body_json));return {...card(body),id:String(entry.id),status:words(body.kind),supersedes:words(body.supersedes)};});
      const old=array(saved.comparedClaims).map(card);
      return {cursor:Number(r.turn_id),at:String(r.created_at),id:'turn:'+r.turn_id,
        decision:words(r.status),title:stored[0]?.content || (r.value?'本轮评估未形成新的当前判断':'此轮的处理记录'),
        input:quotes(Array.isArray(saved.inputs) ? saved.inputs : [r.user_turn_id,r.turn_id].map(turnId=>({turnId,sessionId:r.session_id})),false),
        sourceSnapshot:Array.isArray(saved.inputs),
        compared:old,before:old.find(claim=>claim.id && claim.id===stored[0]?.supersedes)??null,after:stored[0]??null,stored,
        reasons:decisions.map(d=>({content:words(d.content),decision:words(d.decision),reason:words(d.reason),previous:words(d.previousClaimId)})),
        comparisonKnown:Array.isArray(saved.comparedClaims),reason:'', resultId:stored[0]?.id??'',evidenceKey:digest([r.turn_id,assessment.inputFingerprint])};
    })};
  }
  const rows=db.prepare('SELECT * FROM memory_reconciliation_logs WHERE id<? ORDER BY id DESC LIMIT ?').all(token,take);
  return {kind,next:rows.length===take?Number(rows.at(-1)!.id):null,items:rows.map(r=>{
    const after=object(parsed(r.after_json)), old=object(parsed(r.before_json));
    const matched=array(parsed(r.matched_memories_json)).map(card);
    const refs=array(after.sources);
    return {cursor:Number(r.id),at:words(r.created_at),id:'review:'+r.id,decision:words(r.decision),
      status:words(r.status),title:words(r.candidate_title)||card(after).title||words(r.candidate_content),
      candidate:words(r.candidate_content),input:quotes(refs),compared:matched,comparisonKnown:Array.isArray(parsed(r.matched_memories_json)),
      before:r.before_json?card(old):null,after:r.after_json?card(after):null,stored:[],reasons:[],reason:words(r.reason),
      resultId:words(r.result_memory_id),evidenceKey:digest([r.id,r.candidate_fingerprint,r.created_at])};
  })};
}
