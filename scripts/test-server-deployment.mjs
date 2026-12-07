// Synthetic deployment acceptance. Does not inspect or contact the installed app.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { generate } from 'selfsigned';
import WebSocket from 'ws';
import Database from 'better-sqlite3';

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appRoot = path.resolve(process.argv.find(v=>v.startsWith('--app-root='))?.slice(11) || sourceRoot);
fs.mkdirSync(path.join(sourceRoot,'.runtime','server-deployment'),{recursive:true});
const artifacts = fs.mkdtempSync(path.join(sourceRoot,'.runtime','server-deployment','acceptance-'));
const data = path.join(artifacts,'data'), envPath=path.join(artifacts,'private.env');
const token = randomBytes(32).toString('hex');
const processes = new Set(), sockets=new Set();
let proxy, backendPort, logIndex=0;
const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key])=> !/^(SUMOER_|DEEPSEEK_|ARK_|DOUBAO_|MIMO_|OPENAI_|DOTENV_)/u.test(key)));
function launch(extra={}) {
  const child=spawn(process.execPath,[path.join(appRoot,'scripts/start-server.mjs')],{
    cwd:artifacts, env:{...cleanEnv,SUMOER_ENV_PATH:envPath,SUMOER_DATA_DIR:data,SUMOER_PORT:'0',
      SUMOER_LEGACY_CONVERSATIONS:'',DOTENV_CONFIG_OVERRIDE:'true',...extra},
    stdio:['ignore','pipe','pipe'],windowsHide:true,
  });
  processes.add(child); child.once('exit',()=>processes.delete(child));
  let output=''; child.stdout.on('data',chunk=>{output+=chunk;}); child.stderr.on('data',chunk=>{output+=chunk;});
  const logPath=path.join(artifacts,`server-${++logIndex}.log`);
  const save=()=>{assert(!output.includes(token),'logs must not include private access token');fs.writeFileSync(logPath,output);};
  child.once('exit',save);
  return {child,ready:async()=>{
    const deadline=Date.now()+20_000;
    while(Date.now()<deadline) {
      const line=output.split('\n').find(line=>line.startsWith('SUMOER_SERVER_READY '));
      if(line) {save();return JSON.parse(line.slice('SUMOER_SERVER_READY '.length));}
      if(child.exitCode!==null) throw Error(`isolated server exited; see ${logPath}`);
      await delay(50);
    }
    throw Error(`isolated server readiness timeout; see ${logPath}`);
  }};
}
async function stop(child) { if(child.exitCode===null) {const exit=once(child,'exit');child.kill('SIGTERM');await exit;} }
function request(endpoint, {method='GET',body,headers={},trusted=true}={}) {
  return new Promise((resolve,reject)=>{
    const req=https.request(new URL(endpoint,origin),{method,agent:false,family:4,
      ...(trusted?{ca:certificate.cert}:{}),headers:{Origin:origin,...(body?{'Content-Type':'application/json'}:{}),...headers}},res=>{
      let text='';res.on('data',chunk=>{text+=chunk;});res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text,json:()=>JSON.parse(text)}));
    });req.once('error',reject);req.setTimeout(5000,()=>req.destroy(Error('request timeout')));
    req.end(body?JSON.stringify(body):undefined);
  });
}
function openVoice(cookie) {
  return new Promise((resolve,reject)=>{
    const socket=new WebSocket(origin.replace('https:','wss:')+'/api/voice',{ca:certificate.cert,family:4,headers:{Origin:origin,Cookie:cookie}});
    sockets.add(socket);socket.once('close',()=>sockets.delete(socket));
    socket.once('error',reject);socket.once('open',()=>resolve(socket));
  });
}
async function attach(socket,id) {
  const receipt=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{socket.off('message',onMessage);reject(Error('attach receipt timeout'));},5000);
    function onMessage(raw) {const message=JSON.parse(raw.toString());if(message.type==='session_attached'&&message.sessionId===id){clearTimeout(timer);socket.off('message',onMessage);resolve(message);}}
    socket.on('message',onMessage);
  });socket.send(JSON.stringify({type:'session_attach',sessionId:id}));return receipt;
}
const certificate=await generate([{name:'commonName',value:'localhost'}],{
  days:1,extensions:[{name:'subjectAltName',altNames:[{type:2,value:'localhost'}]}],
});
proxy=https.createServer({key:certificate.private,cert:certificate.cert},(req,res)=>{
  const upstream=http.request({host:'127.0.0.1',port:backendPort,path:req.url,method:req.method,headers:req.headers},response=>{
    res.writeHead(response.statusCode,response.headers);response.pipe(res);
  });upstream.on('error',()=>{res.writeHead(502);res.end();});req.pipe(upstream);
});
proxy.on('connection',socket=>{sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));});
proxy.on('upgrade',(req,downstream,head)=>{
  const upstream=http.request({host:'127.0.0.1',port:backendPort,path:req.url,headers:req.headers});
  upstream.on('upgrade',(res,remote,remoteHead)=>{
    sockets.add(remote);remote.on('error',()=>downstream.destroy());downstream.on('error',()=>remote.destroy());remote.once('close',()=>sockets.delete(remote));
    downstream.write(`HTTP/1.1 ${res.statusCode} Switching Protocols\r\n`+Object.entries(res.headers).map(([k,v])=>`${k}: ${v}`).join('\r\n')+'\r\n\r\n');
    if(head.length)remote.write(head);if(remoteHead.length)downstream.write(remoteHead);
    remote.pipe(downstream);downstream.pipe(remote);
    downstream.once('close',()=>remote.destroy());remote.once('close',()=>downstream.destroy());
  });upstream.on('response',res=>{downstream.end(`HTTP/1.1 ${res.statusCode} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);res.resume();});
  upstream.on('error',()=>downstream.destroy());upstream.end();
});
await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
const origin=`https://localhost:${proxy.address().port}`;
const forbiddenData=path.join(artifacts,'desktop-canary','.sumoer-companion','data');
fs.writeFileSync(envPath,`SUMOER_ACCESS_TOKEN=${token}\nSUMOER_TRUSTED_ORIGINS=${origin}\n`+
  `SUMOER_RUNTIME_MODE=desktop\nSUMOER_DATA_DIR=${forbiddenData.replaceAll('\\','/')}\nSUMOER_LEGACY_CONVERSATIONS=forbidden-legacy.db\n`,{mode:0o600});
const checks=[];
try {
  const invalid=launch({SUMOER_ENV_PATH:path.join(artifacts,'missing.env')});
  await assert.rejects(invalid.ready());assert(!fs.existsSync(data));checks.push('invalid-config-does-not-create-store');
  // Prepopulate this test's own state, never the desktop database.
  const {ConversationStore}=await import(pathToFileURL(path.join(appRoot,'dist-server/server/store.js')).href);
  const seed=new ConversationStore(path.join(data,'conversations.db'));
  seed.appendTurn('synthetic-history','user','synthetic server preservation fixture');
  seed.endSession('synthetic-history','manual'); seed.close();
  let server=launch(); const first=await server.ready(); backendPort=first.port;
  assert(!fs.existsSync(forbiddenData),'raw dotenv must not override validated independent paths');
  assert.equal(first.mode,'server'); await delay(250); assert.equal(server.child.exitCode,null); checks.push('closed-stdin-keeps-server-alive');
  assert.equal((await request('/api/connection')).status,401);
  assert.equal((await request('/api/connection',{headers:{'X-Sumoer-Access':'wrong'}})).status,401);
  assert.equal((await request('/api/connection',{headers:{Origin:'https://foreign.example','X-Sumoer-Access':token}})).status,403);
  await assert.rejects(request('/api/connection',{trusted:false})); checks.push('untrusted-TLS-and-origin-and-auth-rejected');
  const paired=await request('/api/access',{method:'POST',body:{token}});assert.equal(paired.status,200);
  const setCookie=paired.headers['set-cookie'][0];for(const flag of ['Secure','HttpOnly','SameSite=Strict'])assert(setCookie.includes(flag));
  const cookie=setCookie.split(';')[0]; checks.push('HTTPS-proxy-secure-pairing');
  const defaultPersona=fs.readFileSync(path.join(appRoot,'config/persona/sumoer.md'),'utf8');
  assert.match(defaultPersona,/^# 示例人设\r?\n/u);
  const publicPersona=await request('/api/persona',{headers:{Cookie:cookie}});
  assert.equal(publicPersona.status,200);
  assert.equal(publicPersona.json().content.trim(),defaultPersona.trim());
  assert.equal(fs.readFileSync(path.join(appRoot,'config/memory/initial-memory.txt'),'utf8'),'');
  let ui=(await request('/api/owner-prompt',{headers:{Cookie:cookie}})).json();
  assert.equal(ui.text,'');assert.equal(ui.locked,false);assert.equal(ui.ownerConfigured,false);
  checks.push('public-persona-empty-memory-and-owner-state');
  assert.equal((await request('/api/owner-prompt/manual-lock',{method:'POST',body:{expectedRevision:ui.revision,manualConfirmed:true}})).status,401);
  assert.equal((await request('/api/owner-prompt/manual-lock',{method:'POST',headers:{Cookie:cookie},body:{expectedRevision:ui.revision}})).status,400);
  const uiLocked=await request('/api/owner-prompt/manual-lock',{method:'POST',headers:{Cookie:cookie},body:{expectedRevision:ui.revision,manualConfirmed:true}});assert.equal(uiLocked.status,200);ui=uiLocked.json();assert.equal(ui.locked,true);
  assert.equal((await request('/api/owner-prompt',{method:'PUT',headers:{Cookie:cookie},body:{text:'automatic',expectedRevision:ui.revision}})).status,403);
  const uiSaved=await request('/api/owner-prompt/manual',{method:'PUT',headers:{Cookie:cookie},body:{text:'用户在设置页手改。',expectedRevision:ui.revision,manualConfirmed:true}});assert.equal(uiSaved.status,200);assert.equal(uiSaved.json().locked,true);
  const stale=await request('/api/owner-prompt/manual',{method:'PUT',headers:{Cookie:cookie},body:{text:'stale',expectedRevision:ui.revision,manualConfirmed:true}});assert.equal(stale.status,409);
  checks.push('manual-settings-no-second-password-auth-CAS-and-lock-retained');
  const ownerKey=randomBytes(32).toString('base64url');
  const ownerRequest=(url,method='GET',body,owner=false)=>request(url,{method,body,headers:{Cookie:cookie,...(owner?{'X-Sumoer-Owner-Key':ownerKey}:{})}});
  assert.equal((await ownerRequest('/api/owner-prompt/owner','POST',{ownerKey})).status,200);
  let owned=(await ownerRequest('/api/owner-prompt')).json();assert(!JSON.stringify(owned).includes(ownerKey));
  const locked=await ownerRequest('/api/owner-prompt/lock','POST',{expectedRevision:owned.revision},true);assert.equal(locked.status,200);owned=locked.json();
  assert.equal((await ownerRequest('/api/owner-prompt','PUT',{text:'automated overwrite',expectedRevision:owned.revision})).status,403);
  const manual=await ownerRequest('/api/owner-prompt','PUT',{text:'用户手动维护：自然温柔的表达。',expectedRevision:owned.revision},true);assert.equal(manual.status,200);assert.equal(manual.json().locked,true);
  const ownerContext=await ownerRequest('/api/context','POST',{query:'无记忆合成检查'});assert(ownerContext.json().system.includes('用户手动维护：自然温柔的表达。'));
  checks.push('owner-prompt-lock-rejects-automation-and-preserves-owner-edit');
  const original={id:77,sessionId:'desktop-synthetic',role:'assistant',content:'这是完整生成内容。',createdAt:'2026-01-01 00:00:00',playback:{interrupted:true,incomplete:true,spokenPrefix:'这是',modelTextOffset:2}};
  const imported=await ownerRequest('/api/memory-reconciliation/source-archive','POST',[{sourceId:'desktop:synthetic:77',origin:'desktop-original',original}]);assert.equal(imported.status,200);
  const archiveDb=new Database(path.join(data,'conversations.db'),{readonly:true});const archive=JSON.parse(archiveDb.prepare('SELECT value FROM app_state WHERE key=?').get('mem0.source-archive.v1').value);archiveDb.close();assert.deepEqual(archive['desktop:synthetic:77'].original,original);checks.push('source-archive-preserves-partial-playback-evidence');
  const duplicate=launch();await assert.rejects(duplicate.ready()); assert.equal(duplicate.child.exitCode,1); checks.push('duplicate-store-writer-rejected');
  const connected=await request('/api/connection',{headers:{Cookie:cookie}});assert.equal(connected.json().instance.mode,'server');
  const history=await request('/api/history',{headers:{Cookie:cookie}}); assert.equal(history.json().total,1);
  const db=new Database(path.join(data,'conversations.db'));db.prepare('INSERT INTO conversation_sessions(session_id) VALUES (?)').run('server-reconnect-fixture'); db.close();
  const firstSocket=await openVoice(cookie);assert.equal((await attach(firstSocket,'server-reconnect-fixture')).status,'attached');
  const closed=once(firstSocket,'close');firstSocket.close();await closed;await delay(100);
  const secondSocket=await openVoice(cookie);assert.equal((await attach(secondSocket,'server-reconnect-fixture')).status,'attached');
  const started=Date.now();await delay(30_500);
  const afterGrace=new Database(path.join(data,'conversations.db'),{readonly:true});
  assert.equal(afterGrace.prepare('SELECT ended_at FROM conversation_sessions WHERE session_id=?').get('server-reconnect-fixture').ended_at,null);
  assert.deepEqual(JSON.parse(afterGrace.prepare('SELECT value FROM app_state WHERE key=?').get('lan.active.sessions.v1').value),['server-reconnect-fixture']);afterGrace.close();
  assert.equal(secondSocket.readyState,WebSocket.OPEN);checks.push(`real-WSS-reconnect-survives-${Date.now()-started}ms-default-grace`);
  const ended=await request('/api/sessions/server-reconnect-fixture/end',{method:'POST',body:{reason:'manual'},headers:{Cookie:cookie}});assert.equal(ended.status,202);
  assert.equal((await attach(secondSocket,'server-reconnect-fixture')).status,'ended');
  const endedSocket=once(secondSocket,'close');secondSocket.close();await endedSocket;checks.push('explicit-end-not-resurrected');
  await stop(server.child);server=launch();const restarted=await server.ready();backendPort=restarted.port;
  assert.equal(restarted.storeId,first.storeId);
  // The dynamic test port changes the cookie name; the persistent access token still works.
  assert.equal((await request('/api/history',{headers:{'X-Sumoer-Access':token}})).json().total,1);
  const ownerAfterRestart=(await request('/api/owner-prompt',{headers:{'X-Sumoer-Access':token}})).json();assert.equal(ownerAfterRestart.locked,true);assert.equal(ownerAfterRestart.text,'用户手动维护：自然温柔的表达。');
  checks.push('restart-preserves-store-and-transcript-and-persistent-token');
  await stop(server.child);
  fs.writeFileSync(path.join(artifacts,'result.json'),JSON.stringify({ok:true,appRoot,checks,scope:'synthetic local HTTPS/WSS; no cloud API or physical phone'},null,2));
  console.log(JSON.stringify({ok:true,checks,artifacts}));
} finally {
  for(const socket of sockets) { if(socket instanceof WebSocket)socket.terminate();else socket.destroy(); }
  await Promise.all([...processes].map(stop));
  await new Promise(resolve=>proxy.close(resolve));
  // Test-only token is unnecessary after completion; retain synthetic DB/log receipts.
  fs.rmSync(envPath,{force:true});
}
