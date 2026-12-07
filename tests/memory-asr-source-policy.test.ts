import {expect,it,vi} from 'vitest';
vi.mock('../server/asr-evidence.js',()=>({readRecognitionEvidence:(store:any,turn:any)=>{
  const raw=store.getState('memory.asr-evidence.v1.'+turn.id);if(!raw)return undefined;
  const review=JSON.parse(raw);if(review.sessionId!==turn.sessionId||review.rawText!==turn.content)throw Error('source mismatch');return review;
}}));
import {hydrateMemoryTurns,assertMemorySourcesEligible} from '../server/memory/asr-source-policy.js';
const turn={id:41,sessionId:'voice',role:'user' as const,content:'我在新原学院学习。'};
function fixture(){const state=new Map<string,string>();return {state,getState:(key:string)=>state.get(key),listSessionTurns:(id:string)=>id==='voice'?[turn]:[]};}
it('uses persisted pending status even if callers forge a clear recognition label',()=>{const s=fixture();s.state.set('memory.asr-evidence.v1.41',JSON.stringify({id:'41',sessionId:'voice',rawText:turn.content,status:'pending'}));expect(hydrateMemoryTurns(s,[{...turn,recognition:{id:'41',status:'clear'}}] as any)[0].recognition?.status).toBe('pending');expect(()=>assertMemorySourcesEligible(s,{contextTurns:[turn],evidence:[turn.content]})).toThrow(/待确认/);});
it('never transfers eligibility between identical text in different turns or sessions',()=>{const s=fixture();s.state.set('memory.asr-evidence.v1.41',JSON.stringify({id:'41',sessionId:'voice',rawText:turn.content,status:'pending'}));expect(()=>assertMemorySourcesEligible(s,{sources:[{turnId:41,sessionId:'voice',role:'user',original:turn.content,quote:turn.content}]})).toThrow();expect(()=>assertMemorySourcesEligible(s,{sources:[{turnId:42,sessionId:'typed',role:'user',original:turn.content,quote:turn.content}]})).not.toThrow();});
it('keeps typed legacy sources independent and fails closed on corrupt persisted voice state',()=>{const s=fixture();expect(hydrateMemoryTurns(s,[turn])[0].content).toBe(turn.content);s.state.set('memory.asr-evidence.v1.41','broken');expect(()=>hydrateMemoryTurns(s,[turn])).toThrow();expect(()=>assertMemorySourcesEligible(s,{source:'manual-edit',evidence:['手动输入的独立原话'],contextTurns:[{role:'user',content:'手动输入的独立原话'}]})).not.toThrow();});
