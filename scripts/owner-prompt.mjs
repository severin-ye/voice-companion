// User-operated editor for the independently owned prompt. Never print credentials.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';

export async function runOwnerPrompt(args=process.argv.slice(2)){
  const command=args[0];
  const option=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
  if(!['export','save','lock','status'].includes(command))throw Error('请选择 export、save、lock 或 status。');
  const profilePath=path.resolve(option('--profile')||path.join(os.homedir(),'.sumoer-companion','owner-prompt','connection.private.json'));
  const profile=JSON.parse(await fs.readFile(profilePath,'utf8'));
  const origin=new URL(profile.origin);
  if(origin.protocol!=='https:'&&!['127.0.0.1','localhost'].includes(origin.hostname))throw Error('专属编辑只允许HTTPS或本机测试服务。');
  if(typeof profile.accessToken!=='string'||!profile.accessToken||typeof profile.ownerKeyFile!=='string')throw Error('专属编辑连接配置不完整。');
  const request=async(endpoint,method='GET',body,owner=false)=>{
    const headers={'X-Sumoer-Access':profile.accessToken,...(body?{'Content-Type':'application/json'}:{})};
    if(owner)headers['X-Sumoer-Owner-Key']=(await fs.readFile(path.resolve(path.dirname(profilePath),profile.ownerKeyFile),'utf8')).trim();
    const r=await fetch(new URL(endpoint,origin),{method,headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});
    const value=await r.json();if(!r.ok)throw Error(r.status===409?'云端已有更新，本地内容未覆盖。请重新导出到另一份文件后比较。':r.status===403?'缺少有效的专属编辑权限，内容没有更改。':`操作未完成：${String(value.error||r.status).replace(/[\r\n]/g,' ').slice(0,150)}`);
    return value;
  };
  const state=await request('/api/owner-prompt');
  if(command==='status')return {name:state.name,locked:state.locked,ownerConfigured:state.ownerConfigured,updatedAt:state.updatedAt};
  const file=path.resolve(option('--file')||path.join(path.dirname(profilePath),'年龄与亲密设定.md'));
  const revisionFile=file+'.revision.json';
  const saveRevision=state=>fs.writeFile(revisionFile,JSON.stringify({origin:origin.origin,revision:state.revision,updatedAt:state.updatedAt},null,2),{mode:0o600});
  if(command==='export'){
    await fs.writeFile(file,state.text+'\n',{flag:'wx',mode:0o600});await saveRevision(state);
    return {exported:true,file,locked:state.locked};
  }
  const text=(await fs.readFile(file,'utf8')).replace(/\r\n/g,'\n').replace(/\n$/,'');
  const baseline=JSON.parse(await fs.readFile(revisionFile,'utf8'));
  if(baseline.origin!==origin.origin)throw Error('本地修订来自其他服务器，未覆盖当前服务器。');
  if(command==='save'){
    const result=await request('/api/owner-prompt','PUT',{text,expectedRevision:baseline.revision},true);await saveRevision(result);
    return {saved:true,locked:result.locked,updatedAt:result.updatedAt};
  }
  if(!args.includes('--confirm'))throw Error('锁定需本人明确运行 lock --confirm。锁后普通自动写入永久拒绝，本人专属编辑仍保留。');
  if(text!==state.text||baseline.revision!==state.revision)throw Error('请先保存本地修改并确认云端版本，再锁定。');
  const result=await request('/api/owner-prompt/lock','POST',{expectedRevision:state.revision},true);await saveRevision(result);
  return {locked:result.locked,lockedAt:result.lockedAt};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  runOwnerPrompt().then(result=>process.stdout.write(JSON.stringify(result,null,2)+'\n')).catch(error=>{process.stderr.write((error instanceof Error?error.message:'操作未完成')+'\n');process.exitCode=1;});
}
