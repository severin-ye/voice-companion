import type {DreamTurn} from './dream-evidence.js';
import {readRecognitionEvidence} from '../asr-evidence.js';
type SourceStore={getState:(key:string)=>string|undefined;listSessionTurns?:(id:string)=>DreamTurn[]};
/** Recognition labels in callers, checkpoints and model metadata are never authority. */
export function hydrateMemoryTurns(store:SourceStore,turns:DreamTurn[]):DreamTurn[]{
  const sessions=new Map<string,DreamTurn[]>();
  const sessionTurns=(id:string)=>{if(!sessions.has(id))sessions.set(id,store.listSessionTurns?.(id)||[]);return sessions.get(id)!;};
  return turns.map(turn=>{
    const {recognition:_supplied,...original}=turn;
    if(turn.role!=='user')return original;
    const canonical=turn.id!=null&&turn.sessionId?sessionTurns(turn.sessionId).find(t=>t.id===turn.id):undefined;
    if(canonical&&(canonical.role!==turn.role||canonical.content!==turn.content))throw Error('识别证据与原始消息不一致，未认证来源');
    const matching=turn.id==null&&turn.sessionId?sessionTurns(turn.sessionId).filter(t=>t.role==='user'&&t.content===turn.content)||[]:[];
    const reviews=matching.map(t=>readRecognitionEvidence(store,t)).filter(r=>r!==undefined);
    const review=reviews.find(r=>r.status==='pending')||readRecognitionEvidence(store,canonical||turn);
    if(!review&&(turn.recognition||canonical?.recognition))throw Error('识别证据缺失，不能认证语音来源');
    return review?{...original,recognition:{id:String(review.id),status:review.status,revision:1}}:original;
  });
}
/** Call immediately before a mutation, including replay of already extracted candidates. */
export function assertMemorySourcesEligible(store:SourceStore,metadata:Record<string,unknown>):void{
  // A full authenticated manual edit has its own submitted user source. Older
  // sources remain historical provenance, rather than support for that edit.
  const sources=metadata.source==='manual-edit'?[]:Array.isArray(metadata.sources)?metadata.sources:[];
  for(const source of sources){
    if(!source||source.role!=='user'||typeof source.original!=='string')continue;
    const turn:DreamTurn={id:source.turnId,sessionId:source.sessionId,role:'user',content:source.original};
    if(hydrateMemoryTurns(store,[turn])[0].recognition?.status==='pending')throw Error('语音原话仍待确认，不能作为已核实记忆来源');
  }
  const evidence=Array.isArray(metadata.evidence)?metadata.evidence.filter((x):x is string=>typeof x==='string'):[];
  const turns=Array.isArray(metadata.contextTurns)?(metadata.contextTurns as DreamTurn[]).map(t=>({...t,sessionId:t.sessionId||(typeof metadata.sessionId==='string'?metadata.sessionId:undefined)})):[];
  for(const turn of hydrateMemoryTurns(store,turns)){
    if(turn.role==='user'&&turn.recognition?.status==='pending'&&evidence.some(q=>turn.content.includes(q)))throw Error('语音原话仍待确认，不能作为已核实记忆来源');
  }
}

/** Factual compilation cannot borrow predicates from an unresolved utterance or
 * its immediate assistant paraphrase. Dialogue and immutable originals stay intact. */
export function factualMemoryTurns(turns:DreamTurn[]):DreamTurn[]{
 let unresolved=false;
 return turns.filter(turn=>{
  if(turn.role==='user'){unresolved=turn.recognition?.status==='pending';return !unresolved;}
  return !unresolved;
 });
}
