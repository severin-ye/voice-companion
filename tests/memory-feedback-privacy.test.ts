import { expect, it, vi } from 'vitest';
import { memoryWriteFeedback, memoryWriteReceipt } from '../shared/memory-write.js';
import { SumoerMemory } from '../server/memory.js';
import { guardMemoryAcknowledgements } from '../shared/memory-ack.js';

const diagnostic = '内部审核 nonSexualRoleOnly=true provider_secret=fixture；不得创建活动规则。';
it('does not speak model-authored diagnostics, candidate text or questions', () => {
 const feedback=memoryWriteFeedback(memoryWriteReceipt({rejected:1,issues:[{
  code:'source_uncertain',reason:diagnostic,candidateContent:'内部候选',question:diagnostic+'你希望我具体改正哪一处？',
 }]}));
 expect(feedback).toContain('未');
 expect(feedback).not.toMatch(/nonSexualRoleOnly|provider_secret|内部候选|改正|[？?]/u);
});
it('keeps diagnostics in the receipt but out of main conversation context and pending questions',async()=>{
 const state=new Map<string,string>();
 const store={getState:(key:string)=>state.get(key),setState:(key:string,value:string)=>state.set(key,value)} as any;
 const service=new SumoerMemory(store,'unused',{});
 vi.spyOn(service,'ensureTurnMemory').mockResolvedValue(memoryWriteReceipt({rejected:1,issues:[{code:'source_uncertain',reason:diagnostic,question:'你希望我具体改正哪一处？'}]}));
 const result=await service.prepareMemoryTurn({sessionId:'s',responseId:'r',userText:'记住我的交流偏好。'});
 expect(result.receipt?.issues?.[0].reason).toBe(diagnostic);
 expect(result.feedback).not.toMatch(/nonSexualRoleOnly|provider_secret|改正|[？?]/u);
 expect(result.systemContext).not.toContain(diagnostic);
 expect(JSON.parse(state.get('mem0.clarification.v1.s')||'[]')).toEqual([]);
});
it('only renders a fixed clarification for an actual missing object',()=>{
 const result=memoryWriteFeedback(memoryWriteReceipt({rejected:1,issues:[{code:'missing_evidence',reason:diagnostic,question:'internal arbitrary question?'}]}));
 expect(result).toContain('具体指哪件事');expect(result).not.toContain(diagnostic);
});
it('delivers a persisted result once despite repeated save claims',async()=>{
 async function* stream(){yield '我已经记住了。我已经保存了。';}
 const feedback='这条内容没有保存为长期记忆。';let out='';
 for await(const part of guardMemoryAcknowledgements(stream(),undefined,undefined,{feedback}))out+=part;
 expect(out.split(feedback).length-1).toBe(1);expect(out).not.toContain('以上述说明为准');
});
it('does not repeat leaked diagnostic history across arbitrarily split deltas',async()=>{
 async function* stream(){yield* [...('内部说明 nonSexualRoleOnly=true。你希望我具体改正哪一处？我已经记住了。')];}
 const feedback='这次尚未保存记忆。';let out='';
 for await(const part of guardMemoryAcknowledgements(stream(),undefined,undefined,{feedback}))out+=part;
 expect(out.trim()).toBe(feedback);
});
