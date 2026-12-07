import type {UsageLedger} from './usage.js';

/** Account snapshots are independent of page refreshes and never generate tokens. */
export function startUsageBalanceMonitor(ledger:UsageLedger,env:NodeJS.ProcessEnv,options:{intervalMs?:number;fetch?:typeof fetch}={}){
 let stopped=false,running=false,timer:ReturnType<typeof setTimeout>|undefined,controller:AbortController|undefined;
 const state:{lastAttemptAt?:string;lastSuccessAt?:string;error?:string;scope:'account'}={scope:'account'};
 const interval=Math.max(300000,options.intervalMs??300000);
 const poll=async()=>{
  if(stopped||running)return;
  let base:URL;try{base=new URL(env.DEEPSEEK_BASE_URL||'https://api.deepseek.com');}catch{state.error='unsupported-endpoint';return;}
  if(base.origin!=='https://api.deepseek.com'||!env.DEEPSEEK_API_KEY?.trim()){state.error='unconfigured-or-custom-endpoint';return;}
  running=true;state.lastAttemptAt=new Date().toISOString();controller=new AbortController();
  const timeout=setTimeout(()=>controller?.abort(),12000);timeout.unref?.();
  try{
   const response=await(options.fetch??fetch)('https://api.deepseek.com/user/balance',{headers:{Authorization:`Bearer ${env.DEEPSEEK_API_KEY.trim()}`},signal:controller.signal,redirect:'error'});
   if(!response.ok){await response.body?.cancel();state.error=`http-${response.status}`;return;}
   const payload=await response.json();
   if(typeof payload.is_available!=='boolean'||!Array.isArray(payload.balance_infos)||payload.balance_infos.length>20)throw Error('invalid-balance');
   const balances=payload.balance_infos.map((b:Record<string,unknown>)=>{
    if(!['CNY','USD'].includes(String(b.currency))||!/^-?\d+(?:\.\d+)?$/.test(String(b.total_balance)))throw Error('invalid-balance');
    return{currency:String(b.currency),totalBalance:Number(b.total_balance),...(typeof b.granted_balance==='string'&&/^-?\d+(?:\.\d+)?$/.test(b.granted_balance)?{grantedBalance:Number(b.granted_balance)}:{}),...(typeof b.topped_up_balance==='string'&&/^-?\d+(?:\.\d+)?$/.test(b.topped_up_balance)?{toppedUpBalance:Number(b.topped_up_balance)}:{})};
   });
   if(stopped)return;
   const observedAt=new Date().toISOString();ledger.recordBalance({provider:'deepseek',observedAt,isAvailable:payload.is_available,balances});state.lastSuccessAt=observedAt;delete state.error;
  }catch{if(!stopped)state.error='balance-unavailable';}
  finally{clearTimeout(timeout);controller=undefined;running=false;}
 };
 const schedule=()=>{if(stopped)return;timer=setTimeout(()=>{void poll().finally(schedule);},interval);timer.unref?.();};
 void poll().finally(schedule);
 return{status:()=>({...state}),close(){stopped=true;if(timer)clearTimeout(timer);controller?.abort();}};
}
