import {createHash} from 'node:crypto';
import type {Express} from 'express';
import {z} from 'zod';
import type {ConversationStore,StoredTurn} from './store.js';
import type {SumoerMemory} from './memory.js';
import type {MemoryWriteReceipt} from '../shared/memory-write.js';
import {createUsageBudget,withUsageBudget,UsageBudgetError} from './usage-budget.js';
import {withUsageContext} from './usage.js';
import type {UsageLedger} from './usage-store.js';

const KEY='mem0.history-recheck.v1.assistant-source-1721';
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)??'undefined').digest('hex');
type Session={id:string;turnIds:number[];sourceHash:string;failedTasks:number;status:'pending'|'running'|'completed'|'failed';receipt?:MemoryWriteReceipt;error?:string;priorAttempts?:Array<{receipt?:MemoryWriteReceipt;error?:string}>};
type Job={id:string;limitCny:number;createdAt:string;ownerHash:string;originalFailures:Array<{key:string;hash:string}>;sessions:Session[];state:'ready'|'running'|'finished'|'stopped';error?:string};

/** One explicitly requested historical repair, using the running service's writer. */
export class MemoryHistoryRecheck {
  private active?:Promise<unknown>;
  private budget?:ReturnType<typeof createUsageBudget>;
  constructor(private store:ConversationStore,private memory:Pick<SumoerMemory,'recheckHistoricalSession'>,private busy:()=>boolean=()=>false,private usage?:UsageLedger){}
  private read():Job|undefined {const raw=this.store.getState(KEY);return raw?JSON.parse(raw):undefined;}
  private save(job:Job){this.store.setState(KEY,JSON.stringify(job));}
  private getBudget(job:Job){return this.budget ||= createUsageBudget(this.store,job.id,job.limitCny);}
  status(){const job=this.read();return job?{...job,originalFailures:undefined,ownerHash:undefined,sessions:job.sessions.map(({turnIds,sourceHash,...s})=>({...s,turnCount:turnIds.length})),budget:this.getBudget(job).getStatus()}:null;}
  prepare(input:{limitCny:number;expectedSessions:number;expectedTasks:number}) {
    const old=this.read();if(old){if(old.limitCny!==input.limitCny||old.sessions.length!==input.expectedSessions||old.originalFailures.length!==input.expectedTasks)throw Error('已有补查任务范围或预算不同，未覆盖');return this.status();}
    if(!Number.isFinite(input.limitCny)||input.limitCny<=0||input.limitCny>3)throw Error('补查预算必须大于零且不超过3元');
    const originalFailures:Job['originalFailures']=[],groups=new Map<string,number>();
    const ids:string[]=JSON.parse(this.store.getState('mem0.turn-write.index.v1')||'[]');
    for(const id of ids){const key='mem0.turn-write.v1.'+id,raw=this.store.getState(key);if(!raw)continue;const state=JSON.parse(raw);
      if(state.attempts<2||!state.receipt?.reasons?.some((r:string)=>r.includes('保存进程在回执持久化前中断')))continue;
      const turns=this.store.listSessionTurns(state.input.sessionId);
      const supplied=state.input.turns as StoredTurn[]|undefined;
      if(!supplied?.length||!turns.length)throw Error('会话原始来源缺失，补查未启动');
      // Some old snapshots include removed/different IDs. They are diagnostic
      // evidence only: extraction below uses the current authoritative turns,
      // never resurrects missing originals from a failed request payload.
      originalFailures.push({key,hash:hash(raw)});groups.set(state.input.sessionId,(groups.get(state.input.sessionId)||0)+1);
    }
    if(groups.size!==input.expectedSessions||originalFailures.length!==input.expectedTasks)throw Error(`历史范围不符：${groups.size}段/${originalFailures.length}任务`);
    const sessions:Session[]=[...groups].map(([id,failedTasks])=>{const turns=this.store.listSessionTurns(id);return{id,failedTasks,turnIds:turns.map(t=>Number(t.id)),sourceHash:hash(turns),status:'pending'};});
    // Finish short complete sessions first; never truncate a source window to save cost.
    sessions.sort((a,b)=>a.turnIds.length-b.turnIds.length||a.id.localeCompare(b.id));
    const job:Job={id:hash(originalFailures),limitCny:input.limitCny,createdAt:new Date().toISOString(),ownerHash:hash(this.store.getState('sumoer.owner-prompt.v1')),originalFailures,sessions,state:'ready'};
    this.getBudget(job);this.save(job);return this.status();
  }
  next(){if(this.active)return this.active;this.active=this.runNext().finally(()=>{this.active=undefined;});return this.active;}
  retrySmallerRequest(){
    const job=this.read();if(!job||this.active||this.busy()||job.state!=='stopped'||job.error!=='exhausted')throw Error('没有预算预留断点');
    const session=job.sessions.find(s=>s.status==='failed'&&s.error==='exhausted');if(!session||(session.priorAttempts?.length||0)>=2)throw Error('预算断点已达到恢复次数');
    this.getBudget(job).retryExhausted();session.priorAttempts=[...(session.priorAttempts||[]),{receipt:session.receipt,error:session.error}];delete session.receipt;delete session.error;session.status='pending';job.state='ready';delete job.error;this.save(job);return this.status();
  }
  resumeTimeout(){
    const job=this.read();if(!job||this.active||this.busy()||job.state!=='stopped'||job.error!=='unverifiable'||!this.usage)throw Error('没有可核验的超时断点');
    const session=job.sessions.find(s=>s.status==='failed'&&s.error==='unverifiable');if(!session||session.priorAttempts?.length)throw Error('超时断点已尝试恢复');
    const result=this.usage.query({jobId:job.id,limit:200});if(result.hasMore||!result.health.writeCoverageComplete)throw Error('费用记录范围不完整');
    const events=result.events.sort((a,b)=>Date.parse(a.startedAt)-Date.parse(b.startedAt)||a.seq-b.seq);
    this.getBudget(job).resumeLastTimeout(events);
    session.priorAttempts=[{receipt:session.receipt,error:session.error}];delete session.receipt;delete session.error;session.status='pending';job.state='ready';delete job.error;this.save(job);return this.status();
  }
  private async runNext(){
    const job=this.read();if(!job)throw Error('尚未建立历史补查任务');
    if(job.state==='finished'||job.state==='stopped')return this.status();
    if(this.busy())throw Error('当前有通话或记忆任务，补查稍后继续');
    const budget=this.getBudget(job);budget.assertUsable();
    if(hash(this.store.getState('sumoer.owner-prompt.v1'))!==job.ownerHash)throw Error('用户设定已变化，补查保留断点');
    for(const original of job.originalFailures)if(hash(this.store.getState(original.key))!==original.hash)throw Error('旧失败回执发生变化，补查保留断点');
    const session=job.sessions.find(s=>s.status==='pending'||s.status==='running');if(!session){job.state='finished';this.save(job);return this.status();}
    const turns=this.store.listSessionTurns(session.id).filter(t=>session.turnIds.includes(Number(t.id)));
    if(hash(turns)!==session.sourceHash)throw Error('会话原话或识别状态已变化，补查保留断点');
    session.status='running';job.state='running';this.save(job);
    try{
      session.receipt=await withUsageBudget(budget,()=>withUsageContext({stage:'memory.history-recheck',trigger:'historical-recheck',jobId:job.id,sessionId:session.id,traceId:job.id,environment:'production'},()=>this.memory.recheckHistoricalSession(job.id,session.id,turns)));
      session.status=session.receipt.failed?'failed':'completed';
      budget.assertUsable();
      job.state=job.sessions.some(s=>s.status==='pending')?'ready':'finished';
    }catch(error){session.status='failed';session.error=error instanceof UsageBudgetError?error.code:'recheck_failed';job.error=session.error;job.state='stopped';}
    this.save(job);return this.status();
  }
}

export function installMemoryHistoryRecheckRoutes(app:Express,recheck:MemoryHistoryRecheck){
  app.get('/api/memory-reconciliation/history-recheck',(_req,res,next)=>{try{res.setHeader('Cache-Control','no-store');res.json(recheck.status());}catch(e){next(e);}});
  app.post('/api/memory-reconciliation/history-recheck',(req,res,next)=>{try{const input=z.object({limitCny:z.number().positive().max(3),expectedSessions:z.number().int().min(1).max(29),expectedTasks:z.number().int().min(1).max(370)}).strict().parse(req.body);res.json(recheck.prepare(input));}catch(e){next(e);}});
  app.post('/api/memory-reconciliation/history-recheck/next',async(_req,res,next)=>{try{res.json(await recheck.next());}catch(e){next(e);}});
  app.post('/api/memory-reconciliation/history-recheck/resume-timeout',(_req,res,next)=>{try{res.json(recheck.resumeTimeout());}catch(e){next(e);}});
  app.post('/api/memory-reconciliation/history-recheck/retry-smaller-request',(_req,res,next)=>{try{res.json(recheck.retrySmallerRequest());}catch(e){next(e);}});
}
