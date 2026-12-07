import {createServer} from 'node:http';
import {once} from 'node:events';
import {afterEach,expect,it,vi} from 'vitest';
import WebSocket from 'ws';
import {attachVoiceServer} from '../server/voice.js';
import {LanCallTracker} from '../server/lan-sessions.js';

const cleanups:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0).reverse())await cleanup();});
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function harness(){
 const ended=new Set<string>(), persona=vi.fn(()=> '合成人设'),latency=vi.fn();
 const tracker=new LanCallTracker({load:()=>[],save:()=>{},isEnded:id=>ended.has(id),end:async id=>{ended.add(id)},graceMs:70});
 const server=createServer();
 const wss=attachVoiceServer({server,env:{},getPersona:persona,memory:{} as any,store:{getSession:(id:string)=>ended.has(id)?{endedAt:'2026-10-20'}:undefined,saveTurnLatency:latency} as any,dreams:{holdSession:()=>()=>{}} as any,explicitMemories:{} as any,onSession:(id,socket)=>tracker.session(id,socket)});
 wss.on('connection',socket=>socket.once('close',()=>tracker.disconnected(socket)));
 server.listen(0,'127.0.0.1');await once(server,'listening');const addr=server.address() as {port:number};
 const clients:WebSocket[]=[];cleanups.push(async()=>{tracker.close();for(const c of clients)c.terminate();for(const c of wss.clients)c.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));});
 const connect=async()=>{const client=new WebSocket(`ws://127.0.0.1:${addr.port}/api/voice`);clients.push(client);await once(client,'open');return client;};
 const attach=async(client:WebSocket,id='ongoing')=>{const message=once(client,'message');client.send(JSON.stringify({type:'session_attach',sessionId:id}));return JSON.parse(String((await message)[0]));};
 return {ended,tracker,persona,latency,connect,attach};
}
it('fragments queued before an end cannot be finalized into new recognition afterwards',async()=>{
 const h=await harness(),c=await h.connect();await h.attach(c);
 c.send(JSON.stringify({type:'utterance',sessionId:'ongoing',utteranceId:'fragment',audio:Buffer.alloc(320).toString('base64'),append:true}));
 await wait(20);h.ended.add('ongoing');
 const reply=once(c,'message');c.send(JSON.stringify({type:'utterance_finalize',sessionId:'ongoing',utteranceId:'fragment'}));
 expect(JSON.parse(String((await reply)[0]))).toMatchObject({type:'session_attached',status:'ended'});
 await wait(20);expect(h.latency).not.toHaveBeenCalled();expect(h.persona).not.toHaveBeenCalled();
});
it('actual socket reconnect attaches before speech and survives the old disconnect grace without another greeting',async()=>{
 const h=await harness(),first=await h.connect();
 expect(await h.attach(first)).toMatchObject({type:'session_attached',sessionId:'ongoing',status:'attached'});
 const closed=once(first,'close');first.close();await closed;await wait(10);
 const second=await h.connect();expect(await h.attach(second)).toMatchObject({status:'attached'});
 expect(await h.attach(second)).toMatchObject({status:'attached'});
 await wait(160);expect(h.ended.size).toBe(0);expect(h.tracker.snapshot()).toEqual([{id:'ongoing',connected:true}]);expect(h.persona).not.toHaveBeenCalled();
 const finalClose=once(second,'close');second.close();await finalClose;await wait(160);expect(h.ended.has('ongoing')).toBe(true);
});
it.each(['manual','silence'])('attach cannot revive an already %s-ended session or invoke the model',async()=>{
 const h=await harness();h.ended.add('finished');const c=await h.connect();
 expect(await h.attach(c,'finished')).toMatchObject({type:'session_attached',sessionId:'finished',status:'ended'});
 const reply=once(c,'message');c.send(JSON.stringify({type:'greeting',sessionId:'finished'}));
 expect(JSON.parse(String((await reply)[0]))).toMatchObject({status:'ended'});
 expect(h.tracker.snapshot()).toEqual([]);expect(h.persona).not.toHaveBeenCalled();
});
it('malformed attach does not register a session',async()=>{
 const h=await harness(),c=await h.connect();const next=once(c,'message');c.send(JSON.stringify({type:'session_attach',sessionId:''}));
 expect(JSON.parse(String((await next)[0])).type).toBe('error');expect(h.tracker.count()).toBe(0);
});
