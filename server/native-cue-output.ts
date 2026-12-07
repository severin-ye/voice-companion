import {spawn as spawnChild,type ChildProcessWithoutNullStreams} from "node:child_process";
import {existsSync,readFileSync} from "node:fs";
import {join} from "node:path";

export type NativeCueKind="ready"|"end"|"search-quick"|"search-deep";
type Command={owner:string;id:string;kind:NativeCueKind;gain:number};
type Options={executable:string;assetDirectory:string;platform?:string;exists?:(path:string)=>boolean;readAsset?:(path:string)=>Buffer;spawn?:typeof spawnChild;startupTimeoutMs?:number};
const DURATIONS:Record<NativeCueKind,number>={ready:420,end:280,"search-quick":880,"search-deep":1800};

/** Only bundled cue identifiers cross this local playback boundary; no caller paths or audio. */
export class NativeCueOutput {
 private child?:ChildProcessWithoutNullStreams;
 private preparation?:Promise<boolean>;
 private closed=false;
 private ready=false;
 private starts=0;
 private readonly cancelled=new Set<string>();
 private readonly pending=new Map<string,{owner:string;resolve:(value:{ok:true;route:"windows"})=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
 constructor(private readonly options:Options){}
 get supported(){return !this.closed&&(this.options.platform??process.platform)==="win32"&&(this.options.exists??existsSync)(this.options.executable);}
 prepare():Promise<boolean>{
  if(!this.supported)return Promise.resolve(false);
  if(this.preparation)return this.preparation;
  if(this.starts>=3)return Promise.resolve(false);
  this.starts+=1;
  this.preparation=new Promise(resolve=>{
   const child=(this.options.spawn??spawnChild)(this.options.executable,[],{windowsHide:true,stdio:["pipe","pipe","pipe"]}) as ChildProcessWithoutNullStreams;
   this.child=child;let buffered="",settled=false;
   const finish=(ok:boolean)=>{if(settled)return;settled=true;clearTimeout(timer);this.ready=ok;resolve(ok);};
   const timer=setTimeout(()=>{finish(false);this.disconnect(child);},this.options.startupTimeoutMs??2500);timer.unref?.();
   child.stdout.on("data",(chunk:Buffer)=>{
    if(this.child!==child)return;
    buffered+=chunk.toString("utf8");if(buffered.length>32768){finish(false);this.disconnect(child);return;}
    let newline:number;
    while((newline=buffered.indexOf("\n"))>=0){const line=buffered.slice(0,newline).trim();buffered=buffered.slice(newline+1);
     if(line==="READY"){finish(true);continue;}
     const [event,id]=line.split("\t");const pending=this.pending.get(id);
     if(!pending)continue;
     if(event==="END"||event==="ERROR"){clearTimeout(pending.timer);this.pending.delete(id);if(event==="END")pending.resolve({ok:true,route:"windows"});else pending.reject(new Error("本机提示音输出失败"));}
    }
   });
   child.stderr.on("data",()=>undefined);
   const disconnected=()=>{if(this.child!==child)return;finish(false);this.disconnect(child);};
   child.on("error",disconnected);child.on("exit",disconnected);
  });
  return this.preparation;
 }
 async play(command:Command):Promise<{ok:true;route:"windows"}>{
  if(!(command.kind in DURATIONS)||!Object.hasOwn(DURATIONS,command.kind)||!Number.isFinite(command.gain)||command.gain<0||command.gain>4||!/^[\w-]{1,100}$/u.test(command.id)||!/^[\w-]{1,100}$/u.test(command.owner))throw new Error("提示音参数无效");
  if(!await this.prepare()||!this.ready||!this.child)throw new Error("本机提示音输出不可用");
  if(this.cancelled.has(`${command.owner}:${command.id}`))throw new Error("提示音已停止");
  if(this.pending.size>=8||this.pending.has(command.id))throw new Error("提示音队列繁忙");
  const bytes=(this.options.readAsset??readFileSync)(join(this.options.assetDirectory,`${command.kind}.wav`));
  if(bytes.length>150000)throw new Error("提示音素材无效");
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{this.stop(command.owner,command.id);},DURATIONS[command.kind]+1800);timer.unref?.();
   this.pending.set(command.id,{owner:command.owner,resolve,reject,timer});
   this.child!.stdin.write(`PLAY\t${command.id}\t${command.gain}\t${bytes.toString("base64")}\n`,error=>{if(error)this.stop(command.owner,command.id);});
  });
 }
 stop(owner:string,id?:string):void{
  if(id){this.cancelled.add(`${owner}:${id}`);while(this.cancelled.size>256)this.cancelled.delete(this.cancelled.values().next().value!);}
  for(const [key,pending] of this.pending){if(pending.owner!==owner||(id&&key!==id))continue;clearTimeout(pending.timer);this.pending.delete(key);this.child?.stdin.write(`STOP\t${key}\n`);pending.reject(new Error("提示音已停止"));}
 }
 close():void{
  if(this.closed)return;this.closed=true;
  this.disconnect(this.child);
 }
 private disconnect(child:ChildProcessWithoutNullStreams|undefined):void{
  if(child!==this.child)return;this.ready=false;this.preparation=undefined;
  for(const pending of this.pending.values()){clearTimeout(pending.timer);pending.reject(new Error("提示音输出已关闭"));}this.pending.clear();
  this.child=undefined;try{child?.stdin.end("EXIT\n");child?.kill();}catch{/* already exited */}
 }
}
