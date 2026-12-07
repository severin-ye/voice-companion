import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import express from 'express';
import {UsageLedger,setUsageLedger,startUsageCall,withUsageContext,usageErrorCode} from '../server/usage.js';
import {installUsageRoutes} from '../server/usage-routes.js';
import {createAccessPolicy,installAccess} from '../server/access.js';
import {startUsageBalanceMonitor} from '../server/usage-balance.js';
import {completeChat,openChatStream} from '../server/chat.js';
import {DreamCoordinator} from '../server/dream.js';
import {estimateUsagePrice} from '../server/usage-pricing.js';
const cleanup:Array<()=>void>=[];
function setup(){const dir=mkdtempSync(join(tmpdir(),'sumoer-usage-integration-'));const ledger=new UsageLedger(join(dir,'usage.sqlite'));setUsageLedger(ledger);cleanup.push(()=>{setUsageLedger(undefined);ledger.close();rmSync(dir,{recursive:true,force:true});});return ledger;}
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();cleanup.splice(0).reverse().forEach(f=>f());});
it('records real SQLite usage under the explicit memory stage without retaining private prompts',async()=>{
 const ledger=setup();vi.stubGlobal('fetch',vi.fn(async()=>Response.json({id:'request-1',choices:[{message:{content:'{}'},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110,prompt_cache_hit_tokens:40,prompt_cache_miss_tokens:60,completion_tokens_details:{reasoning_tokens:5}}})));
 await withUsageContext({trigger:'consolidation',jobId:'group-1',sessionId:undefined},()=>completeChat({requested:'deepseek',workload:'memory',memoryReasoning:'low',usageStage:'memory.source-verify',system:'PRIVATE_CANARY',user:'PRIVATE_CANARY',env:{DEEPSEEK_API_KEY:'test-key'}}));
 expect(ledger.query().events).toHaveLength(1);expect(ledger.query().events[0]).toMatchObject({provider:'deepseek',stage:'memory.source-verify',trigger:'consolidation',jobId:'group-1',thinking:'disabled',usage:{reasoningTokens:5},measurement:'provider'});expect(JSON.stringify(ledger.query())).not.toContain('PRIVATE_CANARY');
});
it('preserves final SSE usage and response linkage through the public chat stream',async()=>{
 const ledger=setup();vi.stubGlobal('fetch',vi.fn(async()=>new Response('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":30,"completion_tokens":2}}\n\ndata: [DONE]\n\n')));
 const stream=await withUsageContext({sessionId:'session-1',trigger:'conversation',traceId:'response-1'},()=>openChatStream({requested:'deepseek',responseId:'response-1',system:'system',user:'你好呀',webSearch:false,env:{DEEPSEEK_API_KEY:'test-key'}}));for await(const _ of stream.deltas){/* consume */}
 expect(ledger.query().events).toHaveLength(1);expect(ledger.query().events[0]).toMatchObject({sessionId:'session-1',responseId:'response-1',stage:'conversation.reply',usage:{inputTokens:30,outputTokens:2}});
});
it('preserves explicit non-memory guard attribution rather than overwriting it as a reply',async()=>{
 const ledger=setup();vi.stubGlobal('fetch',vi.fn(async()=>Response.json({choices:[{message:{content:'guard-result'},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:10}})));
 await completeChat({requested:'deepseek',usageStage:'conversation.memory-claim-check',system:'guard',user:'check',webSearch:false,env:{DEEPSEEK_API_KEY:'test-key'}});
 expect(ledger.query().events[0].stage).toBe('conversation.memory-claim-check');
});
it('only runs explicit bounded maintenance, clears chat attribution, and does not retry errors on a timer',async()=>{
 const ledger=setup();vi.useFakeTimers();const coordinator=new DreamCoordinator({requeueFailedDreams:()=>{},nextPendingDreamSession:()=>undefined} as any,{dreamSession:async()=>0,runMemoryConsolidation:async()=>{startUsageCall({provider:'deepseek',service:'chat'}).finish({status:'error'});return{state:'running',pendingRecords:0,errorRecords:2,heldRecords:0};}});cleanup.push(()=>coordinator.dispose());
 withUsageContext({sessionId:'old',responseId:'old-response'},()=>coordinator.resumePending());await coordinator.waitForIdle();expect(ledger.query().events).toHaveLength(0);
 withUsageContext({sessionId:'old',responseId:'old-response'},()=>coordinator.requestConsolidation());await coordinator.waitForIdle();await vi.advanceTimersByTimeAsync(300000);
 expect(ledger.query().events).toHaveLength(1);const e=ledger.query().events[0];expect(e).toMatchObject({trigger:'consolidation',stage:'memory.consolidation'});expect(e.sessionId).toBeUndefined();expect(e.responseId).toBeUndefined();
});
it('protects the APIs with existing credentials and makes reads without provider requests',async()=>{
 const ledger=setup(),app=express(),token='usage-test-token-0123456789abcdef012345';app.use(express.json());const policy=createAccessPolicy(token,0,{});installAccess(app,policy,token);installUsageRoutes(app,ledger);
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));const port=(server.address() as {port:number}).port;policy.bindPort(port);const nativeFetch=fetch,network=vi.fn(()=>{throw Error('provider call prohibited')});vi.stubGlobal('fetch',network);
 try{for(const path of ['events','events?order=desc&limit=100','events?order=asc&afterSeq=0&limit=200','summary','catalog','balances']){const url=`http://127.0.0.1:${port}/api/usage/${path}`;expect((await nativeFetch(url)).status).toBe(401);expect((await nativeFetch(url,{headers:{'X-Sumoer-Access':token}})).status).toBe(200);}expect(network).not.toHaveBeenCalled();}
 finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});
it('supports latest-first query and stable increment after an older call completes',()=>{
 const ledger=setup();const old=startUsageCall({provider:'x',service:'y'}),recent=startUsageCall({provider:'x',service:'z'});recent.finish({status:'success'});const first=ledger.query({order:'desc',limit:1});expect(first.events[0].service).toBe('z');old.finish({status:'cancelled'});expect(ledger.query({afterSeq:first.cursor}).events[0].id).toBe(old.id);expect(()=>ledger.query({order:'drop' as any})).toThrow();
});
it('polls balances once at startup and never in response to ledger reads',async()=>{
 const ledger=setup();const fetcher=vi.fn(async()=>Response.json({is_available:false,balance_infos:[{currency:'CNY',total_balance:'-1.25',granted_balance:'0.00',topped_up_balance:'-1.25'}]}));const monitor=startUsageBalanceMonitor(ledger,{DEEPSEEK_API_KEY:'secret-never-log'},{fetch:fetcher as typeof fetch});cleanup.push(()=>monitor.close());
 await vi.waitFor(()=>expect(ledger.balances().snapshots).toHaveLength(1));ledger.summary();ledger.query();ledger.catalog();expect(fetcher).toHaveBeenCalledTimes(1);expect(ledger.balances().snapshots[0].balances[0].totalBalance).toBe(-1.25);expect(JSON.stringify(ledger.balances())).not.toContain('secret-never-log');
});
it('keeps tool prices separate from model tokens and recognizes nonbillable empty results',()=>{
 const c={provider:'deepseek',service:'search',endpointHost:'api.deepseek.com',startedAt:'2026-10-28T08:00:00Z',status:'success'};expect(estimateUsagePrice(c,{requests:1,billableRequests:1}).estimated).toBe(.005);expect(estimateUsagePrice(c,{requests:1,billableRequests:0}).estimated).toBe(0);expect(estimateUsagePrice(c,{requests:1}).estimated).toBeNull();expect(estimateUsagePrice({...c,status:'error',httpStatus:429}).estimated).toBe(0);
});
it('uses an explicitly labelled public TTS list estimate only on successful known models',()=>{
 const c={provider:'doubao',service:'tts',model:'seed-tts-2.0',endpointHost:'openspeech.bytedance.com',startedAt:'2026-10-28T08:00:00Z',status:'success',inputChars:100};expect(estimateUsagePrice(c).estimated).toBeCloseTo(.03);expect(estimateUsagePrice({...c,status:'cancelled'}).estimated).toBeNull();expect(estimateUsagePrice({...c,endpointHost:'other.example'}).estimated).toBeNull();
});
it('classifies failures without storing arbitrary upstream exception text',()=>{expect(usageErrorCode(Error('private text'),undefined,402)).toBe('insufficient_balance');expect(usageErrorCode(new DOMException('private','TimeoutError'))).toBe('timeout');expect(usageErrorCode(Error('private'))).toBe('request_failed');});
