import fs from 'node:fs';
import {UsageLedger, type UsageContext, type UsageCallInput, type UsageCallResult} from '../server/usage.js';

// One trial process at a time. A stopped process leaves each unfinished reservation intact.
type Entry = {id:string;trial:string;stage?:string;input:UsageCallInput;upper:number;held:number;started:number;ended?:number;result?:UsageCallResult};
export class PairedBudget extends UsageLedger {
  private entries:Entry[];
  constructor(db:string,readonly journal:string,readonly trial:string,readonly capCny=2) {
    if(!Number.isFinite(capCny)||capCny<=0)throw Error('Invalid budget cap');
    // A failed atomic replacement may contain a reservation absent from the
    // last durable journal. Never silently discard that upper-bound charge.
    if(fs.existsSync(journal+'.tmp'))throw Error('Temporary budget reservation requires explicit recovery');
    super(db);
    this.entries=fs.existsSync(journal)?JSON.parse(fs.readFileSync(journal,'utf8')):[];
    if(this.entries.some(e=>!Number.isFinite(e.held)||e.held<0||e.held>e.upper||!e.ended)) throw Error('Unsettled budget in existing journal');
  }
  private persistReservations(){
    fs.writeFileSync(this.journal+'.tmp',JSON.stringify(this.entries));
    for(let attempt=0;;attempt++){
      try{fs.renameSync(this.journal+'.tmp',this.journal);return;}
      catch(error){
        // Windows scanners can briefly hold the destination. Keep atomic
        // replacement and fail closed after a bounded 150 ms recovery.
        if(!['EPERM','EBUSY','EACCES'].includes((error as NodeJS.ErrnoException).code??'')||attempt>=4)throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10*2**attempt);
      }
    }
  }
  override start(id:string,i:UsageCallInput & UsageContext) {
    let upper:number;
    if(i.provider==='deepseek'&&i.endpointHost==='api.deepseek.com'&&i.service==='chat'&&i.model==='deepseek-flash'&&i.thinking==='disabled'&&Number.isSafeInteger(i.inputTokenUpperBound)&&Number.isSafeInteger(i.maxTokens))upper=(i.inputTokenUpperBound!*2+i.maxTokens!*8)*1.1e-6;
    // Pro peak USD rates 1.32 input / 3.96 output per million, bounded at
    // 8.5 CNY/USD and rounded upward; conservative budget, not an invoice.
    // https://api-docs.deepseek.com/quick_start/pricing/
    else if(i.provider==='deepseek'&&i.endpointHost==='api.deepseek.com'&&i.service==='chat'&&i.model==='deepseek-v4-pro'&&i.thinking==='disabled'&&Number.isSafeInteger(i.inputTokenUpperBound)&&Number.isSafeInteger(i.maxTokens))upper=(i.inputTokenUpperBound!*12+i.maxTokens!*36)*1.1e-6;
    // Official MiMo V2.6 Flash CNY rates: input1/output2 per million; +10% bound.
    // https://mimo.mi.com/models/en-US/mimo-v2.6-flash
    else if(i.provider==='mimo'&&i.endpointHost==='api.xiaomimimo.com'&&i.service==='chat'&&i.model==='mimo-v2.6-flash'&&i.thinking==='disabled'&&Number.isSafeInteger(i.inputTokenUpperBound)&&Number.isSafeInteger(i.maxTokens))upper=(i.inputTokenUpperBound!+i.maxTokens!*2)*1.1e-6;
    else if(i.provider==='ark'&&i.service==='embedding'&&i.endpointHost==='ark.cn-beijing.volces.com'&&i.model==='doubao-embedding-vision-251215'&&Number.isSafeInteger(i.inputTokenUpperBound))upper=i.inputTokenUpperBound!*.7*1.1e-6;
    else if(i.provider==='deepseek'&&i.endpointHost==='api.deepseek.com'&&['search','fetch'].includes(i.service))upper=.006;
    // A bounded non-generation GET /models transport probe; conservatively hold one request.
    else if(i.provider==='deepseek'&&i.endpointHost==='api.deepseek.com'&&i.service==='metadata')upper=.006;
    else if(i.provider==='doubao'&&i.endpointHost==='openspeech.bytedance.com'&&i.service==='asr')upper=.1;
    else if(i.provider==='doubao'&&i.endpointHost==='openspeech.bytedance.com'&&i.service==='tts'&&i.model==='seed-tts-2.0'&&Number.isSafeInteger(i.inputChars))upper=i.inputChars!*.0005+.002;
    else throw Error('Unpriced call: '+i.provider+'/'+i.service);
    if(!Number.isFinite(upper)||upper<=0||this.entries.reduce((n,e)=>n+e.held,0)+upper>this.capCny)throw Error('Budget cap reached before dispatch');
    this.entries.push({id,trial:this.trial,stage:i.stage,input:i,upper,held:upper,started:Date.now()});this.persistReservations();
    super.start(id,{...i,environment:'acceptance'});
  }
  override finish(id:string,r:UsageCallResult) {
    const e=this.entries.find(v=>v.id===id);if(e&&!e.ended) {
      e.ended=Date.now();e.result=r;const u=r.usage;let verified:number|undefined;
      if(r.status==='success'&&r.providerUsageComplete&&r.measurement==='provider'&&u&&Number.isSafeInteger(u.inputTokens)&&u.inputTokens!>=0) {
        if(e.input.service==='embedding')verified=u.inputTokens!*.7*1.1e-6;
        else if(e.input.service==='chat'&&Number.isSafeInteger(u.outputTokens)&&u.outputTokens!>=0){
          const hit=Number.isSafeInteger(u.cacheHitTokens)&&Number.isSafeInteger(u.cacheMissTokens)&&u.cacheHitTokens!>=0&&u.cacheMissTokens!>=0&&u.cacheHitTokens!+u.cacheMissTokens! === u.inputTokens?u.cacheHitTokens!:0;
          verified=e.input.model==='deepseek-v4-pro'?(hit*.4+(u.inputTokens!-hit)*12+u.outputTokens!*36)*1.1e-6
            :(hit*.04+(u.inputTokens!-hit)*2+u.outputTokens!*8)*1.1e-6;
        }
      }
      if(r.status==='success'&&e.input.provider==='mimo'&&e.input.service==='chat'&&r.providerUsageComplete&&r.measurement==='provider'&&u&&Number.isSafeInteger(u.inputTokens)&&Number.isSafeInteger(u.outputTokens)&&u.inputTokens!>=0&&u.outputTokens!>=0) {
        const hit=Number.isSafeInteger(u.cacheHitTokens)&&Number.isSafeInteger(u.cacheMissTokens)&&u.cacheHitTokens!>=0&&u.cacheMissTokens!>=0&&u.cacheHitTokens!+u.cacheMissTokens! === u.inputTokens?u.cacheHitTokens!:0;
        verified=(hit*.02+(u.inputTokens!-hit)+u.outputTokens!*2)*1.1e-6;
      }
      // Successful duration-metered ASR, fixture bounded to <20s. Hold >= one minute at 2 CNY/hour.
      if(r.status==='success'&&e.input.service==='asr'&&u?.inputAudioMs&&u.inputAudioMs<=20000)verified=.04;
      if(verified!==undefined&&verified>=0&&verified<=e.upper)e.held=verified;
      this.persistReservations();
    }super.finish(id,r);
  }
  get pending(){return this.entries.filter(e=>e.trial===this.trial&&!e.ended).length;}
  get count(){return this.entries.filter(e=>e.trial===this.trial).length;}
}
