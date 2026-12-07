// Native-client backend entry. No Electron dependency; same canonical data store.
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {pathToFileURL}=require('node:url');
const {acquireWriterLease,ownerIsLive}=require('../desktop/backend-writer-lease.cjs');
const {assertFormalDataReady}=require('../desktop/formal-data-guard.cjs');
const {resolveBackendUserDataDir}=require('../desktop/formal-data-root.cjs');
const {assertDataIntegrity}=require('../desktop/data-backup.cjs');
const {pinCanonicalDataPaths}=require('../desktop/runtime-env.cjs');
const {readRuntimeRecord,writeRuntimeRecord,removeOwnedRuntimeRecord}=require('../desktop/runtime-record.cjs');
const root=path.resolve(__dirname,'..');
const argument=(name)=>process.argv.find(v=>v.startsWith(`--${name}=`))?.slice(name.length+3);
let userData;
try { userData=resolveBackendUserDataDir(argument('sumoer-user-data-dir')); }
catch { process.stderr.write('SUMOER_STARTUP_ERROR '+JSON.stringify({code:'INVALID_DATA_ROOT',phase:'data',message:'无法确认正式数据目录，已停止启动以保护原有内容'})+'\n');process.exit(1); }
const data=path.join(userData,'data'),envPath=path.join(userData,'.env.local');
const runtimePath=path.join(userData,'runtime.json');
let dataIdentity;

const instanceToken=randomUUID(),accessToken=randomUUID();
let heartbeat,lease,record,startupPhase='data';
function cleanup(){clearInterval(heartbeat);removeOwnedRuntimeRecord(runtimePath,instanceToken);lease?.release();}
process.on('exit',cleanup);
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>process.exit(0));
process.stdin.resume();process.stdin.on('end',()=>process.exit(0));
process.stdin.on('data',(data)=>{if(data.toString().trim()==='stop')process.exit(0);});
async function main(){
  if(!path.isAbsolute(userData)||!fs.existsSync(userData))throw Error('数据仓库不存在，拒绝创建空实例');
  const store=assertFormalDataReady({userDataDir:userData,dataDir:data,envPath});
  dataIdentity=store.dataIdentity;
  assertDataIntegrity(data);
  startupPhase='lock';
  // Another compatible launcher may still be publishing its readiness record.
  const deadline=Date.now()+10000;
  for(;;){
    const existing=readRuntimeRecord(runtimePath);
    if(existing&&ownerIsLive(existing)){
      try {
        const uri=new URL(existing.serviceUrl);
        if(uri.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(uri.hostname)||uri.username||uri.password||uri.pathname!=='/'||uri.search||uri.hash)throw Error('Invalid runtime origin');
        const response=await fetch(`${uri.origin}/api/connection`,{headers:{'X-Sumoer-Access':existing.accessToken},signal:AbortSignal.timeout(1500)});
        const health=await response.json();
        if(response.ok&&existing.storeId===store.storeId&&path.resolve(existing.dataRoot||'')===path.resolve(data)&&existing.dataIdentity===dataIdentity&&health.instanceToken===existing.instanceToken&&health.instance?.dataIdentity===existing.dataIdentity&&health.instance?.storeId===store.storeId&&path.resolve(health.instance?.dataRoot||'')===path.resolve(data)){
          if(health.appVersion!==require('../package.json').version)throw Object.assign(Error('旧版服务仍在运行'),{code:'VERSION_CONFLICT'});
          process.stdout.write(`SUMOER_READY ${JSON.stringify(existing)}\n`);return;
        }
      }catch(error){if(error.code==='VERSION_CONFLICT')throw error;}
    }
    try{lease=acquireWriterLease({userData,instanceToken});break;}
    catch(error){if(error.code!=='WRITER_BUSY'||Date.now()>=deadline)throw error;await new Promise(resolve=>setTimeout(resolve,200));}
  }
  startupPhase='port';
  // Let the actual HTTP listener allocate the port: no reserve/close race.
  const port=Number(argument('sumoer-port')||0);
  Object.assign(process.env,{SUMOER_DATA_IDENTITY:dataIdentity,SUMOER_APP_ROOT:root,SUMOER_ENV_PATH:envPath,SUMOER_RUNTIME_MODE:'desktop',SUMOER_LISTEN_HOST:'127.0.0.1',SUMOER_PORT:String(port),SUMOER_ACCESS_TOKEN:accessToken,SUMOER_INSTANCE_TOKEN:instanceToken,SUMOER_DIAGNOSTICS_DIR:path.join(userData,'diagnostics'),SUMOER_APP_VERSION:require('../package.json').version});
  Object.assign(process.env,{SUMOER_STORE_ID:store.storeId,SUMOER_USER_DATA_ROOT:data});
  pinCanonicalDataPaths(process.env,data);
  record={schemaVersion:2,serviceUrl:`http://127.0.0.1:${port}`,instanceToken,accessToken,pid:process.pid,startedAt:new Date().toISOString(),state:'starting',runtimeMode:'desktop',dataIdentity,dataRoot:data,storeId:store.storeId};
  const publish=(state)=>writeRuntimeRecord(runtimePath,{...record,state,heartbeatAt:new Date().toISOString()});

  startupPhase='backend';
  const {backendListening}=await import(pathToFileURL(path.join(root,'dist-server/server/index.js')).href);
  const address=await backendListening;
  if(!address||typeof address!=='object'||address.port<1)throw Error('服务未监听');
  record.serviceUrl=`http://127.0.0.1:${address.port}`;
  startupPhase='connection';
  const response=await fetch(`${record.serviceUrl}/api/connection`,{headers:{'X-Sumoer-Access':accessToken},signal:AbortSignal.timeout(2000)});
  const health=await response.json();
  if(!response.ok||health.instanceToken!==instanceToken||health.instance.dataIdentity!==record.dataIdentity||health.instance.storeId!==store.storeId||path.resolve(health.instance.dataRoot||'')!==path.resolve(data))throw Error('服务身份不符');
  publish('ready');heartbeat=setInterval(()=>publish('ready'),2000);heartbeat.unref();
  // Consumed privately by Flutter; never mirror this line into diagnostics.
  process.stdout.write(`SUMOER_READY ${JSON.stringify(record)}\n`);
}
main().catch(error=>{
  const code=typeof error?.code==='string'&&/^[A-Z0-9_]+$/.test(error.code)?error.code:'STARTUP_FAILED';
  const message=code==='EADDRINUSE'?'本机服务端口被其他进程占用，请先退出旧版服务再重试'
    :startupPhase==='data'?'现有数据或配置未通过读取检查，已停止启动以保护原有内容'
    :startupPhase==='lock'?'本机数据正在由另一服务使用，请先退出旧版服务再重试'
    :startupPhase==='backend'?'本机服务组件加载失败，请检查完整安装与运行依赖'
    :'本机服务未能通过启动检查，请查看启动诊断后重试';
  const failure={code,phase:startupPhase,message};
  process.stderr.write('SUMOER_STARTUP_ERROR '+JSON.stringify(failure)+'\n');
  try { const directory=path.join(userData,'diagnostics');if(fs.existsSync(userData)){fs.mkdirSync(directory,{recursive:true});fs.writeFileSync(path.join(directory,'flutter-backend-startup.json'),JSON.stringify({...failure,at:new Date().toISOString()}));} }catch{}
  process.exit(1);
});
