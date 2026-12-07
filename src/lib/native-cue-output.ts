import {api} from "./api.js";
export type NativeCueOutput={prepare:()=>Promise<boolean>;play:(id:string,kind:"ready"|"end"|"search-quick"|"search-deep",gain:number)=>Promise<unknown>;stop:(id?:string)=>void};
/** Local Windows pages use a normal application audio stream independent of capture. */
export function createNativeCueOutput():NativeCueOutput|undefined{
 if(typeof window==="undefined"||typeof navigator==="undefined"||!/[Ww]in/u.test(navigator.platform)||!["127.0.0.1","localhost","[::1]"].includes(window.location.hostname))return;
 const owner=crypto.randomUUID();
 return {prepare:async()=>(await api.prepareVoiceCues()).available,play:(id,kind,gain)=>api.playVoiceCue({owner,id,kind,gain}),stop:id=>{void api.stopVoiceCue({owner,id}).catch(()=>undefined);}};
}
