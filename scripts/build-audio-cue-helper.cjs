const {spawnSync}=require('node:child_process');
const {join}=require('node:path');
const {existsSync}=require('node:fs');
if(process.platform==='win32'){
 const root=join(__dirname,'..');
 const compiler=join(process.env.WINDIR||'C:\\Windows','Microsoft.NET','Framework64','v4.0.30319','csc.exe');
 if(!existsSync(compiler))throw new Error('Windows 本机提示音输出编译器不可用');
 const result=spawnSync(compiler,['/nologo','/optimize+','/target:exe',`/out:${join(root,'desktop','audio-cue-helper.exe')}`,join(root,'desktop','audio-cue-helper.cs')],{encoding:'utf8',windowsHide:true});
 if(result.status!==0)throw new Error(result.stdout||result.stderr||'本机提示音输出构建失败');
 console.log('Prepared Windows cue output helper (normal shared audio; system enhancements preserved)');
}
