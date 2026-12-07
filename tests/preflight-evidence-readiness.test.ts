import {afterEach,beforeEach,expect,it,vi} from 'vitest';
vi.mock('../server/deepseek-tools.js',()=>({searchOfficial:vi.fn(),fetchOfficial:vi.fn(),DeepSeekToolError:class extends Error{}}));
import {searchOfficial,fetchOfficial} from '../server/deepseek-tools.js';
import {runPreflightConversation,type PreflightAnswer} from '../server/agent/preflight.js';
import type {ChatInput} from '../server/chat.js';
import {AgentBudget} from '../server/agent/budget.js';
const base:ChatInput={requested:'deepseek',system:'人设',user:'查一下这个术语的定义。',env:{DEEPSEEK_API_KEY:'fixture'},webSearch:true};
const plan=async()=>({memoryQuery:null,publicSearchQuery:'术语定义',searchAfterMemory:false});
const urls=['https://example.org/a','https://example.org/b'];
function deferred<T>(){let resolve!:(value:T)=>void;let reject!:(reason:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
const page=(index:number,content='真实正文')=>({title:`页${index}`,url:urls[index],content});
beforeEach(()=>{vi.resetAllMocks();vi.mocked(searchOfficial).mockResolvedValue(urls.map(url=>({title:url,url,summary:'不能作为正文的摘要'})));});
afterEach(()=>vi.restoreAllMocks());
it.each([0,1])('answers from first readable page %i, cancels the other and ignores late body',async fast=>{
 const reportEvidence=vi.spyOn(AgentBudget.prototype,'reportEvidence');
 const pending=[deferred<ReturnType<typeof page>>(),deferred<ReturnType<typeof page>>()];const signals:AbortSignal[]=[];
 vi.mocked(fetchOfficial).mockImplementation((_key,url,signal)=>{signals[urls.indexOf(url)]=signal!;return pending[urls.indexOf(url)].promise;});
 let receipts='';const answer=vi.fn<PreflightAnswer>(async messages=>{receipts=messages.at(-2)!.content!;return '基于正文回答';});
 const work=runPreflightConversation(base,plan,answer);await vi.waitFor(()=>expect(signals).toHaveLength(2));
 pending[fast].resolve(page(fast));await vi.waitFor(()=>expect(answer).toHaveBeenCalledOnce(),{timeout:200});
 const result=await work;expect(signals[1-fast].aborted).toBe(true);expect(result.sources).toEqual([{title:`页${fast}`,url:urls[fast]}]);
 expect(reportEvidence).not.toHaveBeenCalled();
 expect(result.webSearchUsage).toEqual({toolUsage:1,pageUsage:2});expect(JSON.parse(receipts).readSourceCount).toBe(1);
 expect(JSON.parse(receipts).evidence.filter((item:{tool:string})=>item.tool==='read_page')).toHaveLength(1);
 pending[1-fast].resolve(page(1-fast,'迟到正文'));await new Promise(r=>setTimeout(r,0));expect(receipts).not.toContain('迟到正文');expect(result.search?.sources).toHaveLength(1);
});
it.each(['empty','error'])('does not accept %s before a readable page',async kind=>{
 const second=deferred<ReturnType<typeof page>>();
 vi.mocked(fetchOfficial).mockImplementation((_key,url)=>url===urls[1]?second.promise:kind==='empty'?Promise.resolve(page(0,'   ')):Promise.reject(new Error('page failed')));
 const answer=vi.fn(async()=> '正文回答');const work=runPreflightConversation(base,plan,answer);
 await vi.waitFor(()=>expect(fetchOfficial).toHaveBeenCalledTimes(2));expect(answer).not.toHaveBeenCalled();second.resolve(page(1));expect((await work).sources).toHaveLength(1);
});
it.each(['empty','error'])('preserves no-body failure for all %s pages',async kind=>{
 vi.mocked(fetchOfficial).mockImplementation((_key,url)=>kind==='empty'?Promise.resolve({...page(0,''),url}):Promise.reject(new Error('failed')));
 const answer=vi.fn();const result=await runPreflightConversation(base,plan,answer);expect(answer).not.toHaveBeenCalled();expect(result.text).toContain('没有取得可读取的网页正文');expect(result.sources).toEqual([]);
});
it.each(['请交叉核验这个定义。','比较甲和乙的定义。','请用多个来源确认定义。','分别查甲与乙。','Compare A and B.'])('keeps both reads for %s',async user=>{
 const second=deferred<ReturnType<typeof page>>();vi.mocked(fetchOfficial).mockImplementation((_key,url)=>url===urls[0]?Promise.resolve(page(0)):second.promise);
 const answer=vi.fn(async()=> '两页回答');const work=runPreflightConversation({...base,user},plan,answer);await vi.waitFor(()=>expect(fetchOfficial).toHaveBeenCalledTimes(2));expect(answer).not.toHaveBeenCalled();second.resolve(page(1));expect((await work).sources).toHaveLength(2);
});
it('aborts all started reads on user cancellation without answering',async()=>{
 const controller=new AbortController(),signals:AbortSignal[]=[];
 vi.mocked(fetchOfficial).mockImplementation((_key,_url,signal)=>{signals.push(signal!);return new Promise(()=>{});});
 const answer=vi.fn();const work=runPreflightConversation({...base,signal:controller.signal},plan,answer);const check=expect(work).rejects.toThrow('stop');
 await vi.waitFor(()=>expect(signals).toHaveLength(2));controller.abort(new Error('stop'));await check;expect(signals.every(signal=>signal.aborted)).toBe(true);expect(answer).not.toHaveBeenCalled();
});
it('never releases speculative text while searching',async()=>{
 vi.mocked(fetchOfficial).mockImplementation(async(_key,url)=>page(urls.indexOf(url)));
 const publish=vi.fn();const answer:PreflightAnswer=async(_messages,_signal,emit,speculative)=>{emit?.(speculative?'泄露草稿':'正文回答');return speculative?'泄露草稿':'正文回答';};
 await runPreflightConversation(base,plan,answer,publish);expect(publish.mock.calls.map(call=>call[0]).join('')).toBe('正文回答');
});
