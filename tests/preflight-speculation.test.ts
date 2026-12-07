import {beforeEach, expect, it, vi} from 'vitest';
vi.mock('../server/deepseek-tools.js',()=>({searchOfficial:vi.fn(),fetchOfficial:vi.fn(),DeepSeekToolError:class extends Error{}}));
import {searchOfficial,fetchOfficial} from '../server/deepseek-tools.js';
import {InvalidRetrievalPlan,runPreflightConversation,type PreflightAnswer,type RetrievalPlan} from '../server/agent/preflight.js';
import type {ChatInput} from '../server/chat.js';

const none:RetrievalPlan={memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
const base:ChatInput={requested:'deepseek',system:'人设',user:'今天好累。',env:{DEEPSEEK_API_KEY:'fixture'},webSearch:true};
function deferred<T>() {let resolve!:(value:T)=>void;let reject!:(reason:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
beforeEach(()=>vi.resetAllMocks());

it('buffers a complete speculative answer until a no-tools plan accepts it, without generating twice',async()=>{
 const planning=deferred<RetrievalPlan>(),generated=deferred<void>(),publish=vi.fn();
 const answer=vi.fn<PreflightAnswer>(async(_messages,_signal,emit)=>{emit?.('先休息。');generated.resolve();return '先休息。';});
 const work=runPreflightConversation(base,()=>planning.promise,answer,publish);
 await generated.promise;expect(publish).not.toHaveBeenCalled();
 planning.resolve(none);expect((await work).text).toBe('先休息。');
 expect(publish.mock.calls.map(call=>call[0]).join('')).toBe('先休息。');expect(answer).toHaveBeenCalledOnce();
});

it('flushes accepted buffered deltas then streams the remaining answer in order',async()=>{
 const planning=deferred<RetrievalPlan>(),generated=deferred<void>(),finish=deferred<void>(),publish=vi.fn();
 const answer=vi.fn<PreflightAnswer>(async(_messages,_signal,emit)=>{emit?.('先');generated.resolve();await finish.promise;emit?.('休息。');return '先休息。';});
 const work=runPreflightConversation(base,()=>planning.promise,answer,publish);
 await generated.promise;planning.resolve(none);
 await vi.waitFor(()=>expect(publish).toHaveBeenCalledWith('先'));
 finish.resolve();expect((await work).text).toBe('先休息。');expect(publish.mock.calls.map(call=>call[0]).join('')).toBe('先休息。');
});

it.each(['memory','search','dependent','clarification'] as const)('discards and aborts speculative text for %s, including late deltas from an uncooperative dependency',async kind=>{
 const planning=deferred<RetrievalPlan>(),generated=deferred<void>(),late=deferred<void>(),publish=vi.fn();
 let speculativeSignal:AbortSignal|undefined;
 const memory=vi.fn(async()=>({status:'ok' as const,data:{fact:'真实记忆'}}));
 vi.mocked(searchOfficial).mockResolvedValue([{title:'公告',url:'https://example.org/a'}]);
 vi.mocked(fetchOfficial).mockResolvedValue({title:'公告',url:'https://example.org/a',content:'真实网页正文'});
 const answer=vi.fn<PreflightAnswer>(async(_messages,signal,emit,speculative)=>{
  if(speculative){speculativeSignal=signal;emit?.('不可信草稿');generated.resolve();await late.promise;emit?.('迟到草稿');return '不可信草稿迟到草稿';}
  emit?.('真实回答');return '真实回答';
 });
 let calls=0;
 const input={...base,agent:{queryMemory:memory}};
 const work=runPreflightConversation(input,()=>++calls===1?planning.promise:Promise.resolve({...none,publicSearchQuery:'公告'}),answer,publish);
 await generated.promise;expect(publish).not.toHaveBeenCalled();
 planning.resolve(kind==='memory'?{...none,memoryQuery:'往事'}:kind==='search'?{...none,publicSearchQuery:'公告'}:kind==='dependent'?{...none,memoryQuery:'城市',searchAfterMemory:true}:kind==='clarification'?{...none,clarificationQuestion:'你说哪一件事？'}:none);
 const result=await work;expect(speculativeSignal?.aborted).toBe(true);
 expect(result.text).toBe(kind==='clarification'?'你说哪一件事？':'真实回答');
 late.resolve();await new Promise(resolve=>setTimeout(resolve,0));
 expect(publish.mock.calls.map(call=>call[0]).join('')).toBe(kind==='clarification'?'':'真实回答');
});

it.each(['你的家乡在哪里？','还记得我上次告诉你的书名吗？'])('does not start a draft that a mandatory prefetched recall must discard: %s',async user=>{
 const planning=deferred<RetrievalPlan>(),publish=vi.fn();
 const memory=vi.fn(async()=>({status:'ok' as const,data:{fact:'真实来源'}}));
 const answer=vi.fn<PreflightAnswer>(async(_messages,_signal,emit,speculative)=>{expect(speculative).toBe(false);emit?.('依据来源回答');return '依据来源回答';});
 const work=runPreflightConversation({...base,user,agent:{queryMemory:memory}},()=>planning.promise,answer,publish);
 await new Promise<void>(resolve=>setImmediate(resolve));expect(answer).not.toHaveBeenCalled();expect(publish).not.toHaveBeenCalled();
 planning.resolve(none);expect((await work).text).toBe('依据来源回答');expect(memory).toHaveBeenCalledOnce();expect(answer).toHaveBeenCalledOnce();
});

it.each(['invalid','exception','cancel'] as const)('closes speculative output on %s planning and handles late rejection',async kind=>{
 const planning=deferred<RetrievalPlan>(),generated=deferred<void>(),late=deferred<string>(),controller=new AbortController(),publish=vi.fn();
 let signal:AbortSignal|undefined;
 const answer:PreflightAnswer=async(_messages,current,emit)=>{signal=current;emit?.('草稿');generated.resolve();return late.promise;};
 const work=runPreflightConversation({...base,signal:controller.signal},()=>planning.promise,answer,publish);
 // Attach the expected rejection before triggering it to test the actual lifecycle.
 const check=kind==='invalid'?expect(work).resolves.toHaveProperty('text',expect.stringContaining('再说一次')):expect(work).rejects.toThrow(kind==='exception'?'planner unavailable':'stopped');
 await generated.promise;
 if(kind==='cancel')controller.abort(new Error('stopped'));
 else planning.reject(kind==='invalid'?new InvalidRetrievalPlan():new Error('planner unavailable'));
 await check;expect(signal?.aborted).toBe(true);expect(publish).not.toHaveBeenCalled();
 late.reject(new Error('late upstream error'));await new Promise(resolve=>setTimeout(resolve,0));
});

it('propagates a speculative upstream failure when the accepted plan needs no tools',async()=>{
 const publish=vi.fn();
 await expect(runPreflightConversation(base,async()=>none,async()=>{throw new Error('upstream unavailable');},publish)).rejects.toThrow('upstream unavailable');
 expect(publish).not.toHaveBeenCalled();
});

it('never publishes late accepted-answer deltas after parent cancellation',async()=>{
 const generated=deferred<void>(),late=deferred<void>(),controller=new AbortController(),publish=vi.fn();
 const work=runPreflightConversation({...base,signal:controller.signal},async()=>none,async(_messages,_signal,emit)=>{
  generated.resolve();await late.promise;emit?.('迟到');return '迟到';
 },publish);
 const check=expect(work).rejects.toThrow('stopped');
 await generated.promise;controller.abort(new Error('stopped'));await check;late.resolve();
 await new Promise(resolve=>setTimeout(resolve,0));expect(publish).not.toHaveBeenCalled();
});
