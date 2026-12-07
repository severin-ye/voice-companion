import {createHash} from 'node:crypto';
/** Metadata only. No payload, human text, credentials or addresses are accepted. */
type StateStore={getState:(key:string)=>string|null|undefined;setState:(key:string,value:string)=>void};
const KEY='sumoer.call-diagnostics.v1';
const events=new Set(['activity_create','process_exit','service_create','service_start','service_stop','service_cleanup','service_destroy','wake_renew','remote_lease_release','remote_started','remote_exit','audio_focus','capture_restart','network','network_monitor_unavailable','audio_route','ws_open','ws_failure','ws_closed','reconnect_scheduled','capture_delayed','capture_failure','interruption_pause','interruption_resume','interruption_resume_unconfirmed','interruption_confirm','playback_protocol_failure','call_end','session_attached','heartbeat_timeout','playback_stalled','playback_resumed','playback_gap']);
const numeric=new Set(['timestamp','monotonic','pid','focus','wsCode','httpStatus','inferenceMs','lagMs','attempt','exitReason','exitTimestamp','deviceType','incomingBytes','bufferedBytes','chunkCount','writtenFrames','playbackFrames','pendingBytes','waitMs']);
const flags=new Set(['available','paused','focusSuspended','closed']);
type Event=Record<string,string|number|boolean>;

export function callDiagnosticResponseKey(responseId: string): string {
 return createHash('sha256').update(responseId).digest('hex').slice(0,16);
}

const gapFields = [
 'durationMs', 'gapStartedMonotonic', 'previousSequence', 'sequence', 'previousSegmentSequence', 'segmentSequence',
 'previousChunkMs', 'serverReadyGapMs', 'serverSendGapMs', 'clientReceiveGapMs', 'serverSynthesisWaitMs',
 'senderWaitMs', 'clientReceiveAfterGapMs',
] as const;

function playbackGapHint(event: Event): string {
 const {clientReceiveAfterGapMs, serverReadyGapMs, serverSendGapMs, clientReceiveGapMs, previousChunkMs,
  previousSequence, sequence, serverSynthesisWaitMs} = event;
 if (event.code === 'playback_head_stalled' || (typeof clientReceiveAfterGapMs === 'number' && clientReceiveAfterGapMs <= 0)) {
  return 'device_playback';
 }
 if (typeof clientReceiveAfterGapMs !== 'number' || typeof serverReadyGapMs !== 'number'
   || typeof serverSendGapMs !== 'number' || typeof clientReceiveGapMs !== 'number'
   || typeof previousChunkMs !== 'number' || typeof previousSequence !== 'number' || sequence !== previousSequence + 1) {
  return 'undetermined';
 }
 // Differences of intervals need no common client/server clock. Multiple late
 // stages can overlap, so classify only when one measured delay clearly dominates.
 const delays = [
  {stage: typeof serverSynthesisWaitMs === 'number' && serverSynthesisWaitMs >= 100
    ? 'synthesis_wait' : 'server_audio_supply', ms: serverReadyGapMs - previousChunkMs},
  {stage:'server_send_wait', ms:serverSendGapMs - serverReadyGapMs},
  {stage:'delivery_wait', ms:clientReceiveGapMs - serverSendGapMs},
 ].sort((a,b)=>b.ms-a.ms);
 return delays[0].ms >= 100 && delays[0].ms - Math.max(0, delays[1].ms) >= 60 ? delays[0].stage : 'undetermined';
}

function sanitize(value:unknown,stored=false):Event|undefined{
 if(!value||typeof value!=='object'||Array.isArray(value))return;
 const input=value as Record<string,unknown>;if(typeof input.event!=='string'||!events.has(input.event))return;
 const out:Event={event:input.event};
 for(const [key,v] of Object.entries(input)){
  if(numeric.has(key)&&typeof v==='number'&&Number.isSafeInteger(v)&&Math.abs(v)<=Number.MAX_SAFE_INTEGER)out[key]=v;
  else if(flags.has(key)&&typeof v==='boolean')out[key]=v;
  else if(key==='exception'&&typeof v==='string'&&/^[A-Za-z][A-Za-z0-9.$]{0,64}(?:Exception|Error|Failure)$/.test(v))out[key]=v;
  else if(key==='code'&&(typeof v==='number'&&Number.isSafeInteger(v)||typeof v==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(v)))out[key]=v;
  else if(key==='call'&&typeof v==='string'&&/^(?:[a-f0-9]{8}|[a-f0-9-]{16,40})$/i.test(v))out[key]=v;
  else if(stored&&key==='receivedAt'&&typeof v==='number'&&Number.isSafeInteger(v)&&v>=0)out[key]=v;
  else if(stored&&key==='receivedFor'&&typeof v==='string'&&/^[a-f0-9]{16}$/.test(v))out[key]=v;
  else if(stored&&key==='origin'&&(v==='client'||v==='server'))out[key]=v;
  else if(key==='transport'&&['wifi','cellular','ethernet','bluetooth','vpn','other','unknown'].includes(String(v)))out[key]=String(v);
  else if(key==='messageType'&&['unknown','audio','status','response_end','interrupted','interruption_result','error','transcript'].includes(String(v)))out[key]=String(v);
 }
 if(out.event==='playback_gap'){
  for (const key of gapFields) {
   const field = input[key];
   if (typeof field === 'number' && Number.isSafeInteger(field)
     && field >= (key === 'clientReceiveAfterGapMs' ? -3_600_000 : 0)
     && field <= (key === 'gapStartedMonotonic' ? Number.MAX_SAFE_INTEGER : 3_600_000)) out[key] = field;
  }
  if (typeof out.durationMs !== 'number' || out.durationMs < 100 || typeof out.sequence !== 'number'
    || typeof out.previousSequence !== 'number' || out.sequence < out.previousSequence
    || (out.code !== 'buffer_empty' && out.code !== 'playback_head_stalled')) return;
  if (stored && typeof input.responseKey === 'string' && /^[a-f0-9]{16}$/.test(input.responseKey)) {
   out.responseKey = input.responseKey;
  } else if (typeof input.responseId === 'string' && /^(?:voice-)?[a-f0-9-]{16,64}$/i.test(input.responseId)) {
   out.responseKey = callDiagnosticResponseKey(input.responseId);
  } else return;
  out.stageHint = playbackGapHint(out);
 }
 return out;
}
export function readCallDiagnostics(store:StateStore):Event[]{
 try{const raw=store.getState(KEY);if(!raw||raw.length>256*1024)return [];const data:unknown=JSON.parse(raw);return Array.isArray(data)?data.slice(-256).map(e=>sanitize(e,true)).filter((e):e is Event=>Boolean(e)):[];}catch{return [];}
}
export function recordCallDiagnostics(store:StateStore,input:unknown,context?:{sessionId:string;receivedAt?:number}):void{
 try{
  if(!Array.isArray(input)||!input.length)return;
  const identity=(e:Event)=>JSON.stringify(Object.fromEntries(Object.entries(e).filter(([k])=>!['receivedAt','receivedFor','origin'].includes(k)).sort(([a],[b])=>a.localeCompare(b))));
  const before=readCallDiagnostics(store),seen=new Set(before.map(identity)),next=[...before];
  for(const raw of input.slice(-48)){const e=sanitize(raw);if(!e)continue;const key=identity(e);if(seen.has(key))continue;seen.add(key);
   // This is the receiving connection, never proof of an old journal event's source.
   if(context){e.receivedAt=context.receivedAt??Date.now();e.receivedFor=createHash('sha256').update(context.sessionId).digest('hex').slice(0,16);e.origin='client';}
   next.push(e);}
  if(next.length!==before.length)store.setState(KEY,JSON.stringify(next.slice(-256)));
 }catch{/* Failed diagnostics must not control the call lifetime. */}
}
