import {expect,it,vi} from 'vitest';
import {readCallDiagnostics,recordCallDiagnostics} from '../server/call-diagnostics.js';
const store=()=>{const data=new Map<string,string>();return {getState:(k:string)=>data.get(k),setState:(k:string,v:string)=>data.set(k,v)};};
it('diagnostics whitelist drops credentials, text, audio, URLs and unknown events',()=>{
 const s=store();recordCallDiagnostics(s,[{event:'ws_failure',timestamp:123,pid:1,exception:'SocketTimeoutException',httpStatus:503,cookie:'secret',text:'private',audio:'AAAA',url:'https://secret',call:'https://secret',code:'secret-key',messageType:'private'}, {event:'private words',timestamp:1}]);
 expect(readCallDiagnostics(s)).toEqual([{event:'ws_failure',timestamp:123,pid:1,exception:'SocketTimeoutException',httpStatus:503}]);
});
it('same event batches deduplicate and persisted retention remains bounded',()=>{
 const s=store();const events=Array.from({length:600},(_,i)=>({event:'ws_closed',timestamp:i,wsCode:1006}));
 for(let i=0;i<events.length;i+=48)recordCallDiagnostics(s,events.slice(i,i+48));
 const before=readCallDiagnostics(s);recordCallDiagnostics(s,events.slice(-48));
 expect(readCallDiagnostics(s)).toEqual(before);expect(before).toHaveLength(256);expect(before.at(-1)?.timestamp).toBe(599);
});
it('bad input or storage failure does not interrupt a call',()=>{
 const s={getState:()=>'{broken',setState:vi.fn(()=>{throw Error('disk unavailable')})};
 expect(()=>recordCallDiagnostics(s,[{event:'call_end',timestamp:1,code:'send_failure'}])).not.toThrow();expect(readCallDiagnostics(s)).toEqual([]);
 expect(()=>recordCallDiagnostics(s,{audio:'private'})).not.toThrow();
});

it('preserves native eight-character call tags without trusting client attribution',()=>{
 const s=store();recordCallDiagnostics(s,[{event:'ws_open',timestamp:123,call:'aabb1234',receivedAt:1,receivedFor:'deadbeef',origin:'server'}],{sessionId:'cloud-session',receivedAt:456});
 const e=readCallDiagnostics(s)[0];expect(e.call).toBe('aabb1234');expect(e.receivedAt).toBe(456);expect(e.receivedFor).toMatch(/^[a-f0-9]{16}$/);expect(e.origin).toBe('client');
 expect(e).not.toHaveProperty('sourceSession');
 recordCallDiagnostics(s,[{event:'ws_open',timestamp:123,call:'aabb1234'}],{sessionId:'another-session',receivedAt:789});
 expect(readCallDiagnostics(s)).toEqual([e]);
});
it('client metadata cannot spoof reception outside a trusted context',()=>{
 const s=store();recordCallDiagnostics(s,[{event:'ws_open',call:'aa112233',receivedAt:1,receivedFor:'0011223344556677',origin:'client'}]);
 expect(readCallDiagnostics(s)[0]).not.toHaveProperty('receivedFor');
});

it.each([
  [{clientReceiveAfterGapMs:-130}, 'device_playback'],
  [{clientReceiveAfterGapMs:250,serverReadyGapMs:400,serverSendGapMs:410,clientReceiveGapMs:420,serverSynthesisWaitMs:295}, 'synthesis_wait'],
  [{clientReceiveAfterGapMs:250,serverReadyGapMs:100,serverSendGapMs:105,clientReceiveGapMs:350}, 'delivery_wait'],
  [{clientReceiveAfterGapMs:250,serverReadyGapMs:100,serverSendGapMs:335,clientReceiveGapMs:350}, 'server_send_wait'],
  [{clientReceiveAfterGapMs:250,serverReadyGapMs:100}, 'undetermined'],
] as const)('records a 250ms mid-reply gap and derives its hint from timing evidence %#',(timings, stageHint)=>{
  const s=store();
  const gap={
    event:'playback_gap', code:'buffer_empty', responseId:'b346d9fc-e78d-4e2b-a727-5f3d6cd79283',
    durationMs:250, gapStartedMonotonic:500, previousSequence:3, sequence:4,
    previousSegmentSequence:0, segmentSequence:1, previousChunkMs:100,
    ...timings, audio:'private', stageHint:'spoof',
  };
  recordCallDiagnostics(s,[gap],{sessionId:'call',receivedAt:900});
  recordCallDiagnostics(s,[gap],{sessionId:'call',receivedAt:910});
  const entries=readCallDiagnostics(s);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    event:'playback_gap', durationMs:250, previousSegmentSequence:0, segmentSequence:1,
    responseKey:expect.stringMatching(/^[a-f0-9]{16}$/), stageHint, receivedAt:900,
  });
  expect(entries[0]).not.toHaveProperty('responseId');
  expect(entries[0]).not.toHaveProperty('audio');
});
