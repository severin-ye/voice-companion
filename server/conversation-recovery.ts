import {createHash} from 'node:crypto';
import type {ConversationStore} from './store.js';
import {runChatTurn,type ChatTurnDependencies,type ChatTurnInput} from './chat-turn.js';
import type {ChatStreamEvent} from '../shared/chat-events.js';
import {setTimeout as delay} from 'node:timers/promises';
import {getGrowthResponseReceipt,growthRecordToken,type GrowthResponseReceipt} from './growth/response-scope.js';

export const conversationRecoveryLimits = {
  version:1, maxStorageBytes:Number(process.env.SUMOER_RECOVERY_MAX_BYTES)||256*1024*1024,
  disconnectedGraceMs:Number(process.env.SUMOER_RECOVERY_GRACE_MS)||120_000,
  maxTaskMs:Number(process.env.SUMOER_RECOVERY_TASK_MS)||300_000,
  audioRetentionMs:Number(process.env.SUMOER_RECOVERY_RETENTION_MS)||7*24*60*60*1000,
};
export type RecoveryJob = {input:Omit<ChatTurnInput,'signal'>;status:'pending'|'running'|'done'|'cancelled'|'failed';attempt:number;hash:string;error?:string;growthReceipt?:GrowthResponseReceipt};
export type RecoveryEvent = ChatStreamEvent & {eventId:number;attempt:number};
export class RecoverableChat {
  private active = new Map<string,{controller:AbortController;listeners:Set<(event:RecoveryEvent)=>void>;done:Promise<void>}>();
  constructor(private store:ConversationStore,private dependencies:ChatTurnDependencies,private hold:(sessionId:string)=>()=>void=()=>()=>{}) {}
  cancel(id:string,sessionId:string):void {
    const job=this.store.recoveryGet<RecoveryJob>('chat.job',id);
    if(job&&job.input.sessionId!==sessionId)throw Error('请求不属于当前会话');
    const cancelled:RecoveryJob=job?{...job,status:'cancelled'}:{input:{responseId:id,sessionId,text:'',provider:'auto',sleepMode:false,contextRounds:50},hash:'',status:'cancelled',attempt:0};
    this.store.recoveryPut('chat.job',id,sessionId,cancelled);
    this.active.get(id)?.controller.abort(new DOMException('用户已取消回答','AbortError'));
  }
  async resume():Promise<void> {
    for(const {value:job} of this.store.recoveryList<RecoveryJob>('chat.job')) {
      if(job.growthReceipt?.some(source=>{const record=this.store.growth.get(source.claimId);return !record?.active||growthRecordToken(record)!==source.sourceToken;})){this.cancel(job.input.responseId,job.input.sessionId);continue;}
      if(['pending','running'].includes(job.status)&&!this.store.getSession(job.input.sessionId)?.endedAt) this.start(job);
    }
  }
  async subscribe(input:Omit<ChatTurnInput,'signal'>,emit:(event:RecoveryEvent)=>void,signal?:AbortSignal,afterEventId=0):Promise<void> {
    const hash=createHash('sha256').update(JSON.stringify(input)).digest('hex');
    let job=this.store.recoveryGet<RecoveryJob>('chat.job',input.responseId);
    if(job&&job.input.sessionId!==input.sessionId)throw Error('请求不属于当前会话');
    if(job?.status==='cancelled')throw Error('这条回答已由用户取消');
    if(job?.growthReceipt?.some(source=>{const record=this.store.growth.get(source.claimId);return !record?.active||growthRecordToken(record)!==source.sourceToken;})){
      this.cancel(input.responseId,input.sessionId);throw Error('回答引用的成长来源已变更，旧回答不再恢复');
    }
    if(job&&job.hash!==hash)throw Error('同一请求标识不能用于不同内容');
    if(!job){
      if(this.store.getSession(input.sessionId)?.endedAt)throw Error('会话已结束');
      job={input,hash,status:'pending',attempt:0};
      this.store.recoveryPut('chat.job',input.responseId,input.sessionId,job);
      this.store.appendTurn(input.sessionId,'user',input.text,undefined,undefined,input.responseId);
    }
    // Register and replay without yielding so a live event cannot fall between them.
    const events=this.events(input.responseId);
    for(const event of events)if(event.eventId>afterEventId||job.status==='done'&&event.type==='done')emit(event);
    if(job.status==='done'||job.status==='failed')return;
    this.start(job);
    const running=this.active.get(input.responseId)!;
    running.listeners.add(emit);
    try {
      if(signal?.aborted)return;
      await Promise.race([running.done,new Promise<void>(resolve=>signal?.addEventListener('abort',()=>resolve(),{once:true}))]);
    } finally {running.listeners.delete(emit);}
  }
  events(id:string):RecoveryEvent[]{return this.store.recoveryList<RecoveryEvent>('chat.event',id).map(x=>x.value).sort((a,b)=>a.eventId-b.eventId);}
  private start(original:RecoveryJob):void {
    const id=original.input.responseId;if(this.active.has(id))return;
    const job:RecoveryJob={...original,status:'running',attempt:original.attempt+1};
    this.store.recoveryPut('chat.job',id,job.input.sessionId,job);
    const controller=new AbortController(),listeners=new Set<(event:RecoveryEvent)=>void>();
    let next=this.events(id).at(-1)?.eventId??0;
    const emit=(event:ChatStreamEvent)=>{
      if(this.store.recoveryGet<RecoveryJob>('chat.job',id)?.status==='cancelled')return;
      const saved={...event,eventId:++next,attempt:job.attempt};
      const receipt=getGrowthResponseReceipt();if(receipt.length)job.growthReceipt=receipt;
      if(event.type==='error'&&event.message.includes('成长来源'))job.status='cancelled';
      this.store.recoveryPut('chat.job',id,job.input.sessionId,job);
      this.store.recoveryPut('chat.event',`${id}:${String(next).padStart(12,'0')}`,id,saved,true);
      for(const listener of listeners){try{listener(saved);}catch{/* A lost subscriber never cancels generation. */}}
    };
    const done=Promise.resolve().then(async()=>{
      const release=this.hold(job.input.sessionId),timer=setTimeout(()=>controller.abort(new DOMException('回答恢复已超过运行时限','TimeoutError')),conversationRecoveryLimits.maxTaskMs);
      try {
        let result;
        for(let retry=0;retry<3;retry++){
          try{result=await runChatTurn({...job.input,signal:controller.signal},this.dependencies,emit);break;}
          catch(error){
            if(controller.signal.aborted||retry===2||this.store.recoveryGet<RecoveryJob>('chat.job',id)?.status==='cancelled')throw error;
            await delay(250*2**retry,undefined,{signal:controller.signal});job.attempt++;
            this.store.recoveryPut('chat.job',id,job.input.sessionId,job);
          }
        }
        if(this.store.recoveryGet<RecoveryJob>('chat.job',id)?.status!=='cancelled')this.store.recoveryPut('chat.job',id,job.input.sessionId,{...job,status:result?'done':'failed'});
      } catch(error){
        if(this.store.recoveryGet<RecoveryJob>('chat.job',id)?.status!=='cancelled'){
          emit({type:'error',responseId:id,message:error instanceof Error?error.message:'回答暂时无法恢复'});
          this.store.recoveryPut('chat.job',id,job.input.sessionId,{...job,status:'failed'});
        }
      } finally {clearTimeout(timer);release();this.active.delete(id);}
    });
    this.active.set(id,{controller,listeners,done});
  }
}
