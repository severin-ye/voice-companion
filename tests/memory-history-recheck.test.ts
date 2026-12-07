import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {ConversationStore} from '../server/store.js';
import {MemoryHistoryRecheck} from '../server/memory-history-recheck.js';
import {memoryWriteReceipt} from '../shared/memory-write.js';
import {startUsageCall} from '../server/usage.js';
import {UsageLedger} from '../server/usage-store.js';

const cleanup:Array<()=>void>=[];afterEach(()=>{while(cleanup.length)cleanup.pop()!();});
function fixture(){const dir=mkdtempSync(join(tmpdir(),'sumoer-history-'));const store=new ConversationStore(join(dir,'conversations.db'));cleanup.push(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const session={id:'history-session'};store.appendTurn(session.id,'user','我喜欢阅读历史书。');store.appendTurn(session.id,'assistant','（微笑）我记住了。');
 const turns=store.listSessionTurns(session.id),key='mem0.turn-write.v1.old';store.setState('mem0.turn-write.index.v1',JSON.stringify(['old']));
 const original=JSON.stringify({attempts:2,input:{sessionId:session.id,turns:turns.map(t=>t.role==='assistant'?{...t,content:'我记住了。'}:t)},receipt:{status:'failed',reasons:['保存进程在回执持久化前中断，已达到自动恢复上限，无法确认写入结果']}});store.setState(key,original);
 const recheckHistoricalSession=vi.fn(async()=>memoryWriteReceipt({existing:1}));const service=new MemoryHistoryRecheck(store,{recheckHistoricalSession});
 return{store,session,turns,key,original,recheckHistoricalSession,service};}
it('uses canonical originals, preserves failure receipts, resumes without repeat calls',async()=>{const f=fixture();const prepared=f.service.prepare({limitCny:3,expectedSessions:1,expectedTasks:1});expect(prepared?.sessions).toHaveLength(1);
 await Promise.all([f.service.next(),f.service.next()]);expect(f.recheckHistoricalSession).toHaveBeenCalledTimes(1);expect(f.recheckHistoricalSession.mock.calls[0]).toEqual([prepared!.id,f.session.id,f.turns]);expect(f.store.getState(f.key)).toBe(f.original);expect(f.service.status()?.state).toBe('finished');
 const restored=new MemoryHistoryRecheck(f.store,{recheckHistoricalSession:f.recheckHistoricalSession});await restored.next();expect(f.recheckHistoricalSession).toHaveBeenCalledTimes(1);expect(()=>restored.prepare({limitCny:2,expectedSessions:1,expectedTasks:1})).toThrow('预算不同');
});
it('refuses scope mismatch and source changes before calling providers',async()=>{const f=fixture();expect(()=>f.service.prepare({limitCny:3,expectedSessions:2,expectedTasks:1})).toThrow('范围不符');f.service.prepare({limitCny:3,expectedSessions:1,expectedTasks:1});f.store.setState(f.key,'{}');await expect(f.service.next()).rejects.toThrow('旧失败回执');expect(f.recheckHistoricalSession).not.toHaveBeenCalled();});
it('stops when inner memory code catches an unpriced-provider failure',async()=>{const f=fixture();f.recheckHistoricalSession.mockImplementation(async()=>{try{startUsageCall({provider:'unknown',service:'chat'});}catch{}return memoryWriteReceipt({failed:1});});f.service.prepare({limitCny:3,expectedSessions:1,expectedTasks:1});await f.service.next();expect(f.service.status()?.state).toBe('stopped');expect(f.service.status()?.budget.status).toBe('unverifiable');await f.service.next();expect(f.recheckHistoricalSession).toHaveBeenCalledTimes(1);});

it('resumes a ledger-proven legacy timeout at full reserved cost and retains its failed receipt',async()=>{
 const f=fixture(),prepared=f.service.prepare({limitCny:3,expectedSessions:1,expectedTasks:1})!;
 const key='mem0.history-recheck.v1.assistant-source-1721',job=JSON.parse(f.store.getState(key)!);job.state='stopped';job.error='unverifiable';job.sessions[0].status='failed';job.sessions[0].error='unverifiable';job.sessions[0].receipt=memoryWriteReceipt({failed:1});f.store.setState(key,JSON.stringify(job));
 f.store.setState('sumoer.usage-budget.v1.'+prepared.id,JSON.stringify({version:1,limit:3000000,blocked:'unverifiable',entries:[{id:'old',reserved:3733,state:'unknown'}]}));
 const event={id:'timed-out-call',seq:2,startedAt:'2026-11-04T01:00:00Z',status:'error',errorCode:'timeout',provider:'ark',service:'embedding',model:'doubao-embedding-vision-251215',endpointHost:'ark.cn-beijing.volces.com'};
 const usage=new UsageLedger(':memory:');cleanup.push(()=>usage.close());
 usage.start(event.id,{provider:'ark',service:'embedding',model:event.model,endpointHost:event.endpointHost,jobId:prepared.id});
 usage.finish(event.id,{status:'error',errorCode:'timeout',measurement:'missing'});
 const service=new MemoryHistoryRecheck(f.store,{recheckHistoricalSession:f.recheckHistoricalSession},()=>false,usage);
 const resumed=service.resumeTimeout()!;expect(resumed.budget.committedCny).toBe(.003733);expect(resumed.budget.limitCny).toBe(3);expect(resumed.sessions[0].priorAttempts).toHaveLength(1);
 await service.next();expect(service.status()?.state).toBe('finished');expect(f.store.getState(f.key)).toBe(f.original);expect(()=>service.resumeTimeout()).toThrow();
});
