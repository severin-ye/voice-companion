import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import express from 'express';
import {it,expect,vi} from 'vitest';
import {createAccessPolicy,installAccess} from '../server/access.js';
import {UsageLedger} from '../server/usage-store.js';

it('exchanges only short one-use tickets for scoped read-only sessions; preserves device identity and revocation',async()=>{
 const app=express(),server=createServer(app);await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const port=(server.address() as AddressInfo).port,base=`http://127.0.0.1:${port}`, bootstrap='b'.repeat(40);let selected='a'.repeat(40), policySeed=bootstrap;
 app.use(express.json());installAccess(app,createAccessPolicy(bootstrap,port,{}),bootstrap,()=>({token:bootstrap,policy:createAccessPolicy(policySeed,port,{}, {tlsOnly:false,origins:[],credentialMatches:v=>v===selected})}));
 app.all('/api/usage/summary',(_q,r)=>r.json({ok:true}));app.all('/api/history',(_q,r)=>r.json({ok:true}));
 const post=(path:string,body:unknown={},headers:Record<string,string>={})=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 try{
 expect((await post('/api/usage/open')).status).toBe(401);
 expect((await post('/api/usage/open',{}, {'X-Sumoer-Access':bootstrap})).status).toBe(401);
 expect((await post('/api/usage/open',{}, {'X-Sumoer-Access':selected,Origin:'https://evil.example'})).status).toBe(403);
 const opened=await post('/api/usage/open',{}, {'X-Sumoer-Access':selected}),result=await opened.json();expect(result.ticket).toHaveLength(43);expect(JSON.stringify(result)).not.toContain(selected);expect(opened.headers.get('cache-control')).toBe('no-store');
 const redeemed=await post('/api/usage/session',{ticket:result.ticket});expect(redeemed.status).toBe(200);
 const setCookie=redeemed.headers.get('set-cookie')!,cookie=setCookie.split(';')[0];expect(setCookie).toContain('HttpOnly');expect(setCookie).toContain('SameSite=Strict');expect(setCookie).toContain('Path=/api/usage');expect(setCookie).not.toContain(selected);
 expect((await post('/api/usage/session',{ticket:result.ticket})).status).toBe(401);
 expect((await fetch(base+'/api/usage/summary',{headers:{Cookie:cookie}})).status).toBe(200);
 expect((await fetch(base+'/api/history',{headers:{Cookie:cookie}})).status).toBe(401);
 expect((await post('/api/usage/summary',{}, {Cookie:cookie})).status).toBe(401);
 expect((await post('/api/usage/open',{}, {Cookie:cookie})).status).toBe(401);
 policySeed='different-policy-token'.repeat(3);expect((await fetch(base+'/api/usage/summary',{headers:{Cookie:cookie}})).status).toBe(401);policySeed=bootstrap;
 const sessionClock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+30*86400000+1);expect((await fetch(base+'/api/usage/summary',{headers:{Cookie:cookie}})).status).toBe(401);sessionClock.mockRestore();
 selected='c'.repeat(40);expect((await fetch(base+'/api/usage/summary',{headers:{Cookie:cookie}})).status).toBe(401);
 const next=await (await post('/api/usage/open',{}, {'X-Sumoer-Access':selected})).json(); const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+60001);
 expect((await post('/api/usage/session',{ticket:next.ticket})).status).toBe(401);clock.mockRestore();
 const oldest=await (await post('/api/usage/open',{}, {'X-Sumoer-Access':selected})).json();
 for(let i=0;i<256;i++)await post('/api/usage/open',{}, {'X-Sumoer-Access':selected});
 expect((await post('/api/usage/session',{ticket:oldest.ticket})).status).toBe(401);
 }finally{vi.restoreAllMocks();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});
it('aggregates Korea dates in one range and replaces changed days without double counting started calls',()=>{
 let now=new Date('2026-11-01T14:59:00Z');const ledger=new UsageLedger(':memory:',{now:()=>now});
 try{ledger.start('one',{provider:'unknown',service:'chat',stage:'conversation.reply'});const q={from:'2026-11-01T00:00:00+09:00',to:'2026-11-03T00:00:00+09:00'};
 const initial=ledger.daily(q);expect(initial.replacementDays).toEqual(['2026-11-01']);expect(initial.totals.unknownCostCalls).toBe(1);
 now=new Date('2026-11-01T15:01:00Z');ledger.start('two',{provider:'deepseek',service:'chat',model:'deepseek-flash',endpointHost:'api.deepseek.com',stage:'conversation.reply'});ledger.finish('two',{status:'success',usage:{inputTokens:100,outputTokens:10}});
 const delta=ledger.daily({...q,afterSeq:initial.cursor});expect(delta.replacementDays).toEqual(['2026-11-02']);expect(delta.totals.calls).toBe(1);expect(ledger.daily({...q,afterSeq:delta.cursor}).groups).toEqual([]);
 const pending=ledger.daily({...q,status:'started'});ledger.finish('one',{status:'error'});const removed=ledger.daily({...q,status:'started',afterSeq:pending.cursor});expect(removed.groups).toEqual([]);expect(removed.replacementDays).toEqual(['2026-11-01']);const updated=ledger.daily({...q,afterSeq:delta.cursor});expect(updated.replacementDays).toEqual(['2026-11-01']);expect(updated.totals.calls).toBe(1);expect(updated.totals.started).toBe(0);expect(ledger.summary(q).totals.calls).toBe(2);
 expect(()=>ledger.daily({from:'2020-01-01',to:'2026-01-01'})).toThrow();
 }finally{ledger.close();}
});
