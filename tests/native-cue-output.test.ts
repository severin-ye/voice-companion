import {PassThrough} from "node:stream";
import {EventEmitter} from "node:events";
import {describe,it,expect,vi} from "vitest";
import {NativeCueOutput} from "../server/native-cue-output.js";

function harness(){
 const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:vi.fn()});
 const lines:string[]=[];child.stdin.on("data",data=>lines.push(String(data)));
 const spawn=vi.fn(()=>child);
 const output=new NativeCueOutput({executable:"helper.exe",assetDirectory:"assets",platform:"win32",exists:()=>true,readAsset:()=>Buffer.from("trusted-wav"),spawn:spawn as any,startupTimeoutMs:100});
 return {child,lines,spawn,output};
}
describe("local native cue output",()=>{
 it("recovers from helper exit with a fresh child, but bounds restart attempts",async()=>{
  const h=harness();let ready=h.output.prepare();h.child.stdout.write("READY\n");await ready;h.child.emit("exit",1);
  for(let attempt=0;attempt<2;attempt++){
   const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:vi.fn()});
   h.spawn.mockImplementation(()=>child);ready=h.output.prepare();child.stdout.write("READY\n");expect(await ready).toBe(true);expect(await h.output.prepare()).toBe(true);child.emit("exit",1);
  }
  expect(await h.output.prepare()).toBe(false);expect(h.spawn).toHaveBeenCalledTimes(3);h.output.close();expect(h.output.supported).toBe(false);
 });
 it("does not start a request cancelled before helper preparation finishes",async()=>{
  const h=harness();const play=h.output.play({owner:"a",id:"late",kind:"ready",gain:1});
  h.output.stop("a","late");h.child.stdout.write("READY\n");
  await expect(play).rejects.toThrow(/停止/);expect(h.lines.some(line=>line.startsWith("PLAY"))).toBe(false);h.output.close();
 });
 it("prepares once and resolves playback only on a matching end receipt",async()=>{
  const h=harness();const prepared=h.output.prepare();h.child.stdout.write("READY\n");expect(await prepared).toBe(true);
  expect(await h.output.prepare()).toBe(true);expect(h.spawn).toHaveBeenCalledTimes(1);
  const play=h.output.play({owner:"owner-a",id:"cue-a",kind:"ready",gain:.5});
  await vi.waitFor(()=>expect(h.lines.some(x=>x.startsWith("PLAY\tcue-a\t0.5\t"))).toBe(true));
  let settled=false;void play.then(()=>settled=true);h.child.stdout.write("END\tother\n");await Promise.resolve();expect(settled).toBe(false);
  h.child.stdout.write("START\tcue-a\nEND\tcue-a\n");expect(await play).toMatchObject({ok:true,route:"windows"});h.output.close();
 });
 it("rejects arbitrary assets and bounds gain before handing bytes to the helper",async()=>{
  const h=harness();await expect(h.output.play({owner:"a",id:"x",kind:"../private.env" as any,gain:1})).rejects.toThrow();
  await expect(h.output.play({owner:"a",id:"x",kind:"ready",gain:100})).rejects.toThrow();expect(h.spawn).not.toHaveBeenCalled();h.output.close();
 });
 it("only stops the requesting owner's playback and closes all pending work on exit",async()=>{
  const h=harness();const ready=h.output.prepare();h.child.stdout.write("READY\n");await ready;
  const play=h.output.play({owner:"a",id:"one",kind:"end",gain:1});await vi.waitFor(()=>expect(h.lines.some(x=>x.startsWith("PLAY"))).toBe(true));
  h.output.stop("b","one");expect(h.lines).not.toContain("STOP\tone\n");h.output.stop("a","one");
  await expect(play).rejects.toThrow(/停止/);expect(h.lines).toContain("STOP\tone\n");h.output.close();expect(h.child.kill).toHaveBeenCalled();
 });
});
