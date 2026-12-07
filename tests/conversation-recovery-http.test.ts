import {expect,it} from 'vitest';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

it('real identity-only connection route advertises recovery and real settings routes enforce bounds without provider credentials',async()=>{
 const reservation=createServer();reservation.listen(0,'127.0.0.1');await once(reservation,'listening');const port=(reservation.address() as any).port;await new Promise<void>(r=>reservation.close(()=>r()));
 const dir=mkdtempSync(join(tmpdir(),'sumoer-recovery-http-')),token='isolated-http-recovery-test-token-00000000';
 const base=Object.fromEntries(['SystemRoot','PATH','Path','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]!]));
 const child=spawn(process.execPath,['--import','tsx','server/index.ts'],{cwd:process.cwd(),env:{...base,SUMOER_RUNTIME_MODE:'server',SUMOER_APP_ROOT:process.cwd(),SUMOER_DATA_DIR:dir,SUMOER_PORT:String(port),SUMOER_ACCESS_TOKEN:token,SUMOER_VOICE_ENGINE:'legacy',SUMOER_LAN_ENABLED:'0'},stdio:['ignore','pipe','pipe'],windowsHide:true});
 let logs='';child.stdout.on('data',x=>{logs=(logs+String(x)).slice(-4096);});child.stderr.on('data',x=>{logs=(logs+String(x)).slice(-4096);});
 const url=`http://127.0.0.1:${port}`,headers={'X-Sumoer-Access':token,'Content-Type':'application/json'};
 try{
  let connection:Response|undefined;
  for(let i=0;i<100;i++){
   if(child.exitCode!==null)throw Error('isolated server exited: '+logs);
   try{connection=await fetch(url+'/api/connection',{headers,signal:AbortSignal.timeout(1000)});if(connection.ok)break;}catch{}
   await new Promise(r=>setTimeout(r,100));
  }
  if(!connection?.ok)throw Error('isolated connection probe unavailable: '+logs);
  expect(await connection.json()).toMatchObject({conversationRecoveryVersion:1,conversationRecoveryLimits:{version:1,maxStorageBytes:256*1024*1024}});
  const settings={version:1,maxStorageMiB:96,disconnectedGraceSeconds:80,maxTaskSeconds:160,audioRetentionHours:12};
  expect((await fetch(url+'/api/conversation-recovery/settings',{method:'PUT',headers,body:JSON.stringify(settings)})).status).toBe(200);
  expect(await (await fetch(url+'/api/conversation-recovery/settings',{headers})).json()).toEqual(settings);
  expect((await fetch(url+'/api/conversation-recovery/settings',{method:'PUT',headers,body:JSON.stringify({...settings,maxStorageMiB:1})})).status).toBe(400);
  expect(await (await fetch(url+'/api/connection',{headers})).json()).toMatchObject({conversationRecoveryLimits:{maxStorageBytes:96*1024*1024}});
 }finally{
  const exit=child.exitCode===null?once(child,'exit'):Promise.resolve();if(child.exitCode===null)child.kill();await exit;rmSync(dir,{recursive:true,force:true});
 }
},20_000);
