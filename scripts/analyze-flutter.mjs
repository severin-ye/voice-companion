// Use the SDK's analyzer protocol: its LSP startup currently truncates messages
// for this Windows Unicode project path. This performs the same SDK analysis.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const client=path.join(root,'client');
const sdk=path.join(process.env.USERPROFILE,'.codex/sumoer-dev/flutter/bin/cache/dart-sdk');
const child=spawn(path.join(sdk,'bin/dartaotruntime.exe'),[path.join(sdk,'bin/snapshots/analysis_server_aot.dart.snapshot'),'--protocol=analyzer'],{stdio:['pipe','pipe','pipe'],windowsHide:true});
let pending='',started=false,rootsAccepted=false,finished=false;
const diagnostics=new Map();
const send=(id,method,params)=>child.stdin.write(JSON.stringify({id,method,params})+'\n');
const timer=setTimeout(()=>{console.error('SDK analysis timed out');process.exitCode=1;child.kill();},60000);
child.stderr.on('data',data=>process.stderr.write(data));
child.stdout.on('data',data=>{
  pending+=data.toString();let newline;
  while((newline=pending.indexOf('\n'))>=0){
    const line=pending.slice(0,newline);pending=pending.slice(newline+1);if(!line.trim())continue;
    const message=JSON.parse(line);
    if(message.id==='roots') rootsAccepted=true;
    if(message.error){console.error(JSON.stringify(message.error));process.exitCode=1;child.kill();}
    if(message.event==='analysis.errors') diagnostics.set(message.params.file,message.params.errors);
    if(message.event==='server.status'){
      if(message.params.analysis?.isAnalyzing)started=true;
      else if(started&&rootsAccepted&&!finished){
        finished=true;clearTimeout(timer);
        const errors=[...diagnostics].flatMap(([file,items])=>items.map(item=>({file,...item})));
        for(const item of errors)console.log(`${item.severity} ${path.relative(client,item.file)}:${item.location.startLine} ${item.code}: ${item.message}`);
        console.log(`SDK analysis completed: ${errors.length} diagnostics`);
        if(errors.length)process.exitCode=1;
        send('shutdown','server.shutdown');
      }
    }
  }
});
child.on('exit',code=>{clearTimeout(timer);if(!finished||code)process.exitCode=1;});
send('subscribe','server.setSubscriptions',{subscriptions:['STATUS']});
send('roots','analysis.setAnalysisRoots',{included:[client],excluded:[path.join(client,'build'),path.join(client,'.dart_tool')]});
