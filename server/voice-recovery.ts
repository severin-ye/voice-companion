import {EventEmitter} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import type {WebSocket,WebSocketServer} from 'ws';
import type {ConversationStore} from './store.js';
import {conversationRecoveryLimits} from './conversation-recovery.js';
import {growthRecordToken,type GrowthResponseReceipt} from './growth/response-scope.js';
import {recoveryPayloadHash} from './recovery-payload.js';

type Payload=Record<string,any>;
type Inbox={message:Payload;status:'pending'|'applied'|'failed';attempts:number;error?:string};
export type VoiceRecoveryJob={message:Payload;responseId:string;status:'running'|'done'|'cancelled'|'failed';attempt:number;recognized?:unknown;partialText?:string;partialSegments?:import('../shared/assistant-content.js').AssistantSegment[];growthReceipt?:GrowthResponseReceipt;synthesizedOffset?:number};
export function recoverySourcesValid(store:ConversationStore,receipt:GrowthResponseReceipt=[]):boolean {
  return receipt.every(source=>{const record=store.growth.get(source.claimId);return Boolean(record?.active&&growthRecordToken(record)===source.sourceToken);});
}
export function voiceResponseId(sessionId:string,utteranceId:string):string{return 'voice-'+createHash('sha256').update(JSON.stringify([sessionId,utteranceId])).digest('hex').slice(0,40);}
export class RecoverableVoiceSocket extends EventEmitter {
  readonly OPEN=1;readonly readyState=1;sessionId?:string;transport?:WebSocket;durable=false;
  readonly inputCursors=new Map<string,number>();readonly finalized=new Set<string>();
  private dispatchError?:unknown;
  private timer?:ReturnType<typeof setTimeout>; private next=0;
  private audioEpoch = randomUUID();
  constructor(readonly store:ConversationStore){super();this.on('recovery_business_error',error=>{this.dispatchError=error;});}
  dispatch(payload:Payload):void {this.dispatchError=undefined;this.emit('message',Buffer.from(JSON.stringify(payload)));if(this.dispatchError)throw this.dispatchError;}
  send(raw:string):void {
    const event=JSON.parse(raw) as Payload;
    const timing = event.type === 'audio' && Number.isSafeInteger(event.serverAudioReadyMs)
      ? {serverAudioReadyMs:event.serverAudioReadyMs,serverSynthesisWaitMs:event.serverSynthesisWaitMs}
      : undefined;
    if (timing) {
      delete event.serverAudioReadyMs;
      delete event.serverSynthesisWaitMs;
    }
    if(this.durable&&this.sessionId&&event.type!=='delivery_ack'){
      if(event.type==='session_attached')event.recoveryVersion=1;
      if(event.responseId){const job=this.store.recoveryGet<VoiceRecoveryJob>('voice.job',event.responseId);if(job)event.recoveryAttempt=job.attempt;}
      event.eventId=++this.next;
      this.store.recoveryPut('voice.cursor',this.sessionId,this.sessionId,{eventId:this.next});
      this.store.recoveryPut('voice.event',`${this.sessionId}:${String(this.next).padStart(12,'0')}`,this.sessionId,event,true);
      if(event.type==='interruption_result'&&event.confirmed===true){
        const committed=this.store.recoveryList<Payload>('voice.input',this.sessionId).some(x=>x.value.type==='interruption_commit'&&x.value.responseId===event.responseId&&x.value.utteranceId===event.utteranceId);
        if(committed)setImmediate(()=>this.emit('message',Buffer.from(JSON.stringify({type:'interruption_commit',responseId:event.responseId,utteranceId:event.utteranceId}))));
      }
    }
    if(this.transport?.readyState===1) {
      const liveEvent = timing ? {
        ...event, ...timing, serverAudioEpoch:this.audioEpoch, serverAudioSentMs:Math.round(performance.now()),
      } : event;
      this.transport.send(JSON.stringify(liveEvent));
    }
  }
  bind(transport:WebSocket|undefined,sessionId?:string):void {
    if (transport !== this.transport) this.audioEpoch = randomUUID();
    clearTimeout(this.timer);this.transport=transport;
    if(sessionId){this.sessionId=sessionId;this.durable=true;this.next=Math.max(this.next,this.store.recoveryGet<{eventId:number}>('voice.cursor',sessionId)?.eventId??0,...this.store.recoveryList<Payload>('voice.event',sessionId).map(x=>Number(x.value.eventId)||0));}
  }
  detach(transport:WebSocket|undefined):void {
    if(this.transport!==transport)return;this.transport=undefined;
    if(!this.durable){this.emit('close',1006);return;}
    this.timer=setTimeout(()=>this.emit('close',1006),conversationRecoveryLimits.disconnectedGraceMs);this.timer.unref();
  }
  stop():void {clearTimeout(this.timer);this.emit('close',1000);this.transport=undefined;}
  replay(after:number,playback?:Payload):void {
    const events=this.store.recoveryList<Payload>('voice.event',this.sessionId).map(x=>x.value).sort((a,b)=>a.eventId-b.eventId);
    const cancelled=new Set(this.store.recoveryList<Payload>('voice.cancel',this.sessionId).map(x=>x.value.responseId));
    for(const {value:job} of this.store.recoveryList<VoiceRecoveryJob>('voice.job',this.sessionId))if(job.status==='cancelled'||!recoverySourcesValid(this.store,job.growthReceipt)){
      cancelled.add(job.responseId);this.store.recoveryPut('voice.cancel',`${this.sessionId}:${job.responseId}`,this.sessionId!,{responseId:job.responseId},true);
      this.store.recoveryPut('voice.job',job.responseId,this.sessionId!,{...job,status:'cancelled'});
    }
    const completed=new Set(this.store.recoveryList<Payload>('voice.input',this.sessionId).filter(x=>x.value.type==='playback_complete').map(x=>x.value.responseId));
    for(const event of events){
      if(cancelled.has(event.responseId)&&['audio','response_end','status'].includes(event.type))continue;
      if(completed.has(event.responseId)&&event.type==='audio')continue;
      const missed=event.eventId>after;
      const unplayed=event.type==='audio'&&playback&&playback.responseId===event.responseId&&event.sequence>=playback.sequence;
      if(!missed&&!unplayed)continue;
      if(event.type==='audio'&&playback&&playback.responseId===event.responseId&&event.sequence<playback.sequence)continue;
      if(event.type==='audio'&&playback&&playback.responseId===event.responseId&&event.sequence===playback.sequence&&playback.playedBytes>=Buffer.byteLength(event.audio,'base64'))continue;
      if(this.transport?.readyState===1)this.transport.send(JSON.stringify({...event,replayed:true}));
    }
    for(const {value:job} of this.store.recoveryList<VoiceRecoveryJob>('voice.job',this.sessionId))if(job.status==='done'&&job.partialText&&!cancelled.has(job.responseId)&&this.store.recoveryGet('voice.completed',job.responseId)&&!events.some(event=>event.type==='transcript'&&event.role==='assistant'&&event.final&&event.responseId===job.responseId)){
      this.send(JSON.stringify({type:'transcript',role:'assistant',text:job.partialText,segments:job.partialSegments,final:true,responseId:job.responseId}));
    }
    // A crash can land after the done checkpoint but before its end event.
    // Recreate that terminal event only after replaying the original audio.
    for(const {value:job} of this.store.recoveryList<VoiceRecoveryJob>('voice.job',this.sessionId))if(job.status==='done'&&!cancelled.has(job.responseId)&&!this.store.recoveryGet('voice.completed',job.responseId)&&!events.some(event=>event.type==='response_end'&&event.responseId===job.responseId)){
      this.send(JSON.stringify({type:'response_end',responseId:job.responseId,replayed:true}));
    }
  }
}

/** Durable business acknowledgement is deliberately separate from websocket send success. */
export function installVoiceRecovery(wss:WebSocketServer,store:ConversationStore,start:(socket:WebSocket)=>void):void {
  const sessions=new Map<string,RecoverableVoiceSocket>();
  const prune=setInterval(()=>{try{store.recoveryPrune(conversationRecoveryLimits.audioRetentionMs);}catch{/* Storage errors are reported by the next durable receive. */}},60_000);prune.unref();
  wss.on('close',()=>{clearInterval(prune);for(const runtime of sessions.values())runtime.stop();sessions.clear();});
  const connect=(transport?:WebSocket)=>{
    let runtime=new RecoverableVoiceSocket(store);runtime.bind(transport);start(runtime as unknown as WebSocket);
    const dispatch=(payload:Payload)=>runtime.dispatch(payload);
    const cancel=(responseId:string)=>{
      store.recoveryPut('voice.cancel',`${runtime.sessionId}:${responseId}`,runtime.sessionId!,{responseId},true);
      const job=store.recoveryGet<VoiceRecoveryJob>('voice.job',responseId);
      if(job&&job.message.sessionId===runtime.sessionId)store.recoveryPut('voice.job',responseId,runtime.sessionId!,{...job,status:'cancelled'});
      dispatch({type:'interrupt',responseId});
    };
    const savePlayback=(progress:Payload)=>{
      if(typeof progress.responseId!=='string'||!Number.isSafeInteger(progress.sequence)||progress.sequence<0)return;
      const job=store.recoveryGet<VoiceRecoveryJob>('voice.job',progress.responseId);
      if(job?.message.sessionId!==runtime.sessionId)return;
      const chunks=store.recoveryList<Payload>('voice.chunk',runtime.sessionId).filter(x=>x.value.responseId===progress.responseId).map(x=>x.value);
      const chunk=chunks.find(x=>x.sequence===progress.sequence);if(!chunk)return;
      const playedBytes=progress.playedBytes===undefined?chunk.bytes:Math.min(chunk.bytes,Math.max(0,Number(progress.playedBytes)||0));
      const old=store.recoveryGet<Payload>('voice.playback',progress.responseId);
      if(old&&(old.sequence>progress.sequence||old.sequence===progress.sequence&&old.playedBytes>=playedBytes))return;
      store.recoveryPut('voice.playback',progress.responseId,runtime.sessionId!,{responseId:progress.responseId,sequence:progress.sequence,playedBytes});
    };
    const drain=(utteranceId?:string)=>{
      const pending=utteranceId?store.recoveryUtterance<Payload>(runtime.sessionId!,utteranceId):store.recoveryList<Payload>('voice.input',runtime.sessionId).map(x=>x.value);
      const groups=new Map<string,Payload[]>();
      for(const message of pending)if(message.utteranceId&&['utterance','utterance_finalize'].includes(message.type)){
        const group=groups.get(message.utteranceId)||[];group.push(message);groups.set(message.utteranceId,group);
      }
      for(const [utteranceId,messages] of groups){
        const id=voiceResponseId(runtime.sessionId!,utteranceId);
        if(runtime.finalized.has(id)||store.recoveryGet('voice.job',id)||store.recoveryGet('voice.cancel',`${runtime.sessionId}:${id}`))continue;
        const byIndex=new Map<number,Payload>();
        for(const message of messages.filter(x=>x.type==='utterance')){
          const prior=byIndex.get(message.chunkIndex);
          if(prior&&prior.audio!==message.audio)throw Error('同一语音分段的内容发生冲突，已保留原分段');
          byIndex.set(message.chunkIndex,message);
        }
        const chunks=[...byIndex.values()].sort((a,b)=>a.chunkIndex-b.chunkIndex);
        const sourceResponse=chunks[0]?.interruptionResponseId;
        if(sourceResponse&&pending.some(x=>x.type==='interruption_abandon'&&x.responseId===sourceResponse&&x.utteranceId===utteranceId))continue;
        const committed=sourceResponse&&pending.some(x=>x.type==='interruption_commit'&&x.responseId===sourceResponse&&x.utteranceId===utteranceId);
        const final=messages.find(x=>x.type==='utterance_finalize'||x.finalize===true);
        const bytes=chunks.reduce((sum,x)=>sum+Buffer.byteLength(x.audio,'base64'),0);
        if(bytes>16*1024*1024)throw Error('本句原音过长，已保留分段并暂停识别');
        let next=runtime.inputCursors.get(id)??0;
        // Feed contiguous PCM to the existing streaming ASR as soon as it lands;
        // a missing frame fences finalization without delaying earlier recognition.
        while(byIndex.has(next)){
          dispatch({...byIndex.get(next),...(committed?{interruptionResponseId:undefined}:{}),append:true,finalize:false});next++;runtime.inputCursors.set(id,next);
        }
        if(!final)continue;
        const count=final.chunkCount??(final.chunkIndex===undefined?undefined:final.chunkIndex+1);
        if(!Number.isSafeInteger(count)||count<1||next!==count||chunks.length!==count)continue;
        runtime.finalized.add(id);
        dispatch({type:'utterance_finalize',sessionId:runtime.sessionId,utteranceId,endedAt:final.endedAt??chunks.at(-1)?.endedAt});
      }
    };
    const apply=(message:Payload)=>{
      if(message.type==='session_end'){
        store.recoveryPut('voice.ended',runtime.sessionId!,runtime.sessionId!,{ended:true},true);runtime.stop();sessions.delete(runtime.sessionId!);return;
      }
      if(message.type==='playback_progress')savePlayback(message);
      if(message.type==='playback_complete'){
        const job=store.recoveryGet<VoiceRecoveryJob>('voice.job',message.responseId);
        if(!job||job.message.sessionId!==runtime.sessionId)throw Error('播放完成回执不属于当前通话');
        runtime.emit('recovery_complete',message.responseId);
        if(job&&job.message.sessionId===runtime.sessionId&&job.status==='done')store.recoveryPut('voice.playback',message.responseId,runtime.sessionId!,{responseId:message.responseId,completed:true,sequence:Number.MAX_SAFE_INTEGER,playedBytes:0});
      }
      if(message.type==='interrupt')cancel(message.responseId);
      else if(['utterance','utterance_finalize'].includes(message.type))drain(message.utteranceId);
      else dispatch(message);
    };
    const retries=new Map<string,ReturnType<typeof setTimeout>>();
    const applyInbox=(key:string,inbox:Inbox)=>{
      if(inbox.status==='applied'||inbox.status==='failed')return;
      try{
        apply(inbox.message);const current=store.recoveryGet<Inbox>('voice.inbox',key)??inbox;store.recoveryPut('voice.inbox',key,runtime.sessionId!,{...current,status:'applied',attempts:inbox.attempts+1});
      }catch(error){
        const attempts=inbox.attempts+1,failed=attempts>=3;
        const pending:Inbox={...inbox,status:failed?'failed':'pending',attempts,error:error instanceof Error?error.message:String(error)};
        store.recoveryPut('voice.inbox',key,runtime.sessionId!,pending);
        if(failed){runtime.send(JSON.stringify({type:'error',code:'recovery_delivery_failed',message:'这条消息已保存，但自动处理三次均失败：'+pending.error}));return;}
        runtime.emit('recovery_reset_input');runtime.inputCursors.clear();runtime.finalized.clear();
        const timer=setTimeout(()=>{retries.delete(key);const current=store.recoveryGet<Inbox>('voice.inbox',key);if(current?.status==='pending'&&!store.recoveryGet('voice.ended',runtime.sessionId!))applyInbox(key,current);},250*2**(attempts-1));timer.unref();retries.set(key,timer);
      }
    };
    runtime.once('close',()=>{for(const timer of retries.values())clearTimeout(timer);retries.clear();});
    const receive=(raw:Buffer|string)=>{
      try {
        if(runtime.durable&&runtime.transport!==transport){transport?.close(4009,'语音连接已由新连接接替');return;}
        const message=JSON.parse(raw.toString()) as Payload;
        if(message.type==='session_attach'&&message.recoveryVersion===1){
          if(typeof message.sessionId!=='string'||!message.sessionId.trim()||message.sessionId.length>160)throw Error('通话标识无效');
          const historical=store.recoveryList<Payload>('voice.input',message.sessionId).map(x=>x.value);
          if(store.getSession(message.sessionId)?.endedAt||store.recoveryGet('voice.ended',message.sessionId)||historical.some(x=>x.type==='session_end')){
            if(historical.some(x=>x.type==='session_end')){
              store.recoveryPut('voice.ended',message.sessionId,message.sessionId,{ended:true},true);
              for(const {key,value:inbox} of store.recoveryList<Inbox>('voice.inbox',message.sessionId))if(inbox.message.type==='session_end'&&inbox.status==='pending')store.recoveryPut('voice.inbox',key,message.sessionId,{...inbox,status:'applied',attempts:inbox.attempts+1});
            }
            transport?.send(JSON.stringify({type:'session_attached',sessionId:message.sessionId,status:'ended',recoveryVersion:1}));return;
          }
          const existing=sessions.get(message.sessionId);const restored=!existing;
          if(existing&&existing!==runtime){runtime.stop();runtime=existing;}
          runtime.bind(transport,message.sessionId);sessions.set(message.sessionId,runtime);
          runtime.once('close',()=>{if(sessions.get(message.sessionId)===runtime)sessions.delete(message.sessionId);});
          for(const id of (Array.isArray(message.cancelledResponseIds)?message.cancelledResponseIds:[]))if(typeof id==='string')cancel(id);
          if(restored)for(const {value:control} of store.recoveryList<Payload>('voice.input',message.sessionId))if(['interrupt','interruption_commit'].includes(control.type)&&typeof control.responseId==='string')cancel(control.responseId);
          if(restored)for(const control of historical)if(control.type==='playback_complete'){
            apply(control);
          }
          if(message.playback?.responseId){savePlayback(message.playback);dispatch({type:'playback_progress',...message.playback});}
          dispatch(message);
          transport?.send(JSON.stringify({type:'recovery_attached',sessionId:message.sessionId,recoveryVersion:1}));
          const latest=store.recoveryList<Payload>('voice.playback',message.sessionId).at(-1)?.value;
          runtime.replay(Number.isSafeInteger(message.afterEventId)?message.afterEventId:0,message.playback??latest);
          if(restored){
            for(const {value:job} of store.recoveryList<VoiceRecoveryJob>('voice.job',message.sessionId))if(['running','done'].includes(job.status)&&!store.recoveryGet<Payload>('voice.playback',job.responseId)?.completed)runtime.emit('recovery_resume',job);
            drain();
            for(const {key,value:inbox} of store.recoveryList<Inbox>('voice.inbox',message.sessionId))if(inbox.status==='pending')applyInbox(key,inbox);
          }
          return;
        }
        if(message.type==='call_diagnostics'){
          // Telemetry uses the live session and must never enter the recoverable input ledger.
          if(!message.sessionId||message.sessionId===runtime.sessionId)dispatch(message);
          return;
        }
        if(!runtime.durable){dispatch(message);return;}
        if(message.sessionId&&message.sessionId!==runtime.sessionId)throw Error('消息不属于当前通话');
        if(typeof message.deliveryId!=='string'||!message.deliveryId||message.deliveryId.length>200)throw Error('可恢复消息缺少固定送达标识');
        const key=`${runtime.sessionId}:${message.deliveryId}`,payloadHash=recoveryPayloadHash(message);
        const receipt=store.recoveryGet<{payloadHash:string;archived?:boolean}>('voice.receipt',key);
        if(receipt&&receipt.payloadHash!==payloadHash)throw Error('同一送达标识不能用于不同内容');
        if(receipt?.archived){runtime.send(JSON.stringify({type:'delivery_ack',deliveryId:message.deliveryId}));return;}
        if(store.recoveryGet('voice.ended',runtime.sessionId!))throw Error('通话已结束');
        if(message.type==='utterance'&&(!Number.isSafeInteger(message.chunkIndex)||message.chunkIndex<0||message.chunkIndex>4096||!message.utteranceId))throw Error('语音分段编号无效');
        if(message.type==='utterance'){
          const audio=Buffer.from(message.audio??'','base64');
          if(!audio.length||audio.length%2||audio.length>16*1024*1024)throw Error('语音分段内容无效或过长');
          store.recoveryPut('voice.frame',JSON.stringify([runtime.sessionId,message.utteranceId,message.chunkIndex]),runtime.sessionId!,{sha256:createHash('sha256').update(audio).digest('hex'),interruptionResponseId:message.interruptionResponseId??null},true);
        }
        if(message.type==='utterance_finalize'&&(typeof message.utteranceId!=='string'||!Number.isSafeInteger(message.chunkCount)||message.chunkCount<1||message.chunkCount>4097))throw Error('语音句末缺少有效分段总数');
        const added=store.recoveryPut('voice.input',key,runtime.sessionId!,message,true);
        if(!receipt)store.recoveryPut('voice.receipt',key,runtime.sessionId!,{payloadHash,archived:false},true);
        let inbox=store.recoveryGet<Inbox>('voice.inbox',key);
        if(!inbox){inbox={message,status:'pending',attempts:0};store.recoveryPut('voice.inbox',key,runtime.sessionId!,inbox);}
        runtime.send(JSON.stringify({type:'delivery_ack',deliveryId:message.deliveryId}));
        if(added||inbox.status==='pending')applyInbox(key,inbox);
      }catch(error){if(transport?.readyState===1)transport.send(JSON.stringify({type:'error',code:'recovery_error',message:error instanceof Error?error.message:'对话恢复失败'}));}
    };
    transport?.on('message',raw=>receive(Buffer.from(raw.toString())));
    transport?.on('close',()=>runtime.detach(transport));
    return {receive,pause:()=>runtime.detach(transport)};
  };
  wss.on('connection',transport=>{connect(transport);});
  // Resume accepted work from this store before a client reconnects. No network
  // or account identity is inferred; only already-authenticated inbox rows qualify.
  if(typeof store.recoveryList==='function'){
    const pendingSessions=new Set(store.recoveryList<Inbox>('voice.inbox').filter(x=>x.value.status==='pending').map(x=>x.sessionId));
    for(const {value:job} of store.recoveryList<VoiceRecoveryJob>('voice.job'))if(job.status==='running')pendingSessions.add(job.message.sessionId);
    for(const sessionId of pendingSessions)if(sessionId&&!store.getSession(sessionId)?.endedAt&&!store.recoveryGet('voice.ended',sessionId)){
      const runtime=connect();runtime.receive(JSON.stringify({type:'session_attach',sessionId,recoveryVersion:1,afterEventId:Number.MAX_SAFE_INTEGER}));runtime.pause();
    }
  }
}
