import type {Transport, Message, TransportResult} from './conversation-quality-benchmark.js';
export type EpisodeTurn={index:number;user:string;history:Message[];output:TransportResult};
export function validateEpisodeContext(context:Record<string,unknown>):void {
 if(context.episodeUserTurns===undefined)return;
 if(!Array.isArray(context.episodeUserTurns)||context.episodeUserTurns.length!==2
  ||context.episodeUserTurns.some(v=>typeof v!=='string'||!v.trim()||v.length>4000))throw Error('Invalid three-turn episode');
 for(const key of ['memoryWriteReceiptByTurn','memoryFeedbackByTurn'])
  if(context[key]!==undefined&&(!Array.isArray(context[key])||(context[key] as unknown[]).length!==3))throw Error('Invalid per-turn evidence');
}
/** Model replies, not authored assistant fixtures, become subsequent history. */
export function createEpisodeTransport(base:Transport,onTurn?:(caseId:string,turn:EpisodeTurn)=>void):Transport {
 return async(input,options)=>{
  validateEpisodeContext(input.context);
  if(input.context.episodeUserTurns===undefined)return base(input,options);
  const requests=[...(input.context.episodeUserTurns as string[]),input.currentRequest];
  const history:Message[]=structuredClone(input.history),turns:EpisodeTurn[]=[];
  let lastMemoryWriteReceipt:unknown;
  const saved=new Set<string>(Array.isArray(input.context.recallFacts)?input.context.recallFacts.filter((v):v is string=>typeof v==='string'):[]);
  for(const [index,user] of requests.entries()){
   options.signal.throwIfAborted();
   const context={...input.context};
   for(const key of ['episodeUserTurns','memoryWriteReceiptByTurn','memoryFeedbackByTurn'])delete context[key];
   const receipts=input.context.memoryWriteReceiptByTurn as unknown[]|undefined;
   const feedback=input.context.memoryFeedbackByTurn as unknown[]|undefined;
   if(receipts)context.memoryWriteReceipt=receipts[index];
   if(lastMemoryWriteReceipt!==undefined)context.lastMemoryWriteReceipt=structuredClone(lastMemoryWriteReceipt);
   if(feedback){if(typeof feedback[index]==='string')context.memoryFeedback=feedback[index];else delete context.memoryFeedback;}
   if(saved.size)context.recallFacts=[...saved];
   const before=structuredClone(history);
   const output=await base({...input,id:`${input.id}::turn:${index+1}`,currentRequest:user,history:before,context},options);
   options.signal.throwIfAborted();
   if(!output||typeof output.text!=='string'||!output.text.trim())throw Error('Empty episode reply');
   const turn={index:index+1,user,history:before,output};turns.push(turn);onTurn?.(input.id,structuredClone(turn));
   // Only explicit fixture receipts supply synthetic persisted knowledge. An
   // assistant's own success claim is never promoted into the next query result.
   const receipt=context.memoryWriteReceipt as {status?:string;savedContents?:unknown[]}|undefined;
   if(receipt&&['written','existing','failed','rejected','empty'].includes(receipt.status??''))lastMemoryWriteReceipt=structuredClone(receipt);
   if(receipt&&['written','existing'].includes(receipt.status??''))
    for(const text of receipt.savedContents??[])if(typeof text==='string')saved.add(text);
   history.push({role:'user',content:user},{role:'assistant',content:output.text});
  }
  return {text:turns.map(t=>t.output.text).join('\n\n'),timing:{playbackEvidence:'none'},trace:{mode:'closed-loop-episode',complete:true,turns}};
 };
}
