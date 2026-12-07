import {describe,it,expect,vi} from "vitest";
import {LocalVoiceCuePlayer,DEFAULT_VOICE_CUE_SETTINGS} from "../src/lib/voice-cue.js";
import type {NativeCueOutput} from "../src/lib/native-cue-output.js";
const context=()=>({state:"running",currentTime:0,decodeAudioData:vi.fn(async()=>({duration:.42})),createBufferSource:vi.fn(()=>{throw new Error("should use confirmed native output");})}) as unknown as AudioContext;
const fetchAudio=vi.fn(async()=>({ok:true,status:200,arrayBuffer:async()=>new ArrayBuffer(2)})) as unknown as typeof fetch;
describe("native cue lifecycle",()=>{
 it("queues the first decoded cue until native output preparation finishes",async()=>{
  let prepared!:(ready:boolean)=>void;
  const native:NativeCueOutput={prepare:()=>new Promise(resolve=>{prepared=resolve;}),play:vi.fn(async()=>({ok:true})),stop:vi.fn()};
  const c=context(),player=new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS,fetchAudio,console,undefined,{},native);
  const preload=player.preload(c);await vi.waitFor(()=>expect(c.decodeAudioData).toHaveBeenCalledTimes(4));
  player.play(c,"ready",false);player.startSearchLoop(c,"early","quick",false);expect(native.play).not.toHaveBeenCalled();
  prepared(true);await preload;await vi.waitFor(()=>expect(native.play).toHaveBeenCalledTimes(2));player.stop();
 });
 it("waits for actual native completion and cancels only its own cue on stop",async()=>{
  let complete!:(value:unknown)=>void;
  const native:NativeCueOutput={prepare:vi.fn(async()=>true),play:vi.fn(()=>new Promise(resolve=>{complete=resolve;})),stop:vi.fn()};
  const c=context(),player=new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS,fetchAudio,console,undefined,{},native);
  await player.preload(c);player.play(c,"ready",false);expect(player.isOneShotActive()).toBe(true);
  const waiting=player.whenIdle();let finished=false;void waiting?.then(()=>finished=true);await Promise.resolve();expect(finished).toBe(false);
  complete({ok:true});await waiting;expect(player.isOneShotActive()).toBe(false);expect(c.createBufferSource).not.toHaveBeenCalled();
  player.play(c,"end",true);const id=vi.mocked(native.play).mock.calls.at(-1)![0];player.stop();expect(native.stop).toHaveBeenCalledWith(id);expect(player.isOneShotActive()).toBe(false);complete({ok:true});
 });
 it("does not restart a cancelled search when a late native result arrives",async()=>{
  vi.useFakeTimers();
  try{
   let complete!:(value:unknown)=>void;
   const native:NativeCueOutput={prepare:vi.fn(async()=>true),play:vi.fn(()=>new Promise(resolve=>{complete=resolve;})),stop:vi.fn()};
   const c=context(),player=new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS,fetchAudio,console,undefined,{},native);
   await player.preload(c);player.startSearchLoop(c,"op","quick",true);expect(native.play).toHaveBeenCalledTimes(1);
   player.stopSearchLoop();complete({ok:true});await vi.advanceTimersByTimeAsync(5000);expect(native.play).toHaveBeenCalledTimes(1);expect(player.isSearchLoopActive()).toBe(false);player.stop();
  }finally{vi.useRealTimers();}
 });
});
