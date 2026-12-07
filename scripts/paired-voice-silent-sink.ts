export type PlaybackEvent = {
  type: 'first_signal' | 'progress';
  atMs: number;
  sequence: number;
  playedBytes?: number;
};

/** Virtual 24 kHz mono sink. Only byte inspection and timers, with no device or OS audio API. */
export class SilentPcmSink {
  private nextFree = 0;
  private signalled = false;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  constructor(private readonly onEvent:(event:PlaybackEvent)=>void) {}
  append(pcm: Buffer, sequence:number) {
    if (!pcm.length || pcm.length % 2 || !Number.isSafeInteger(sequence)) throw Error('Invalid PCM packet');
    const now=Date.now(), start=Math.max(now,this.nextFree);
    this.nextFree=start+pcm.length/48;
    if (!this.signalled) {
      for (let i=0;i<pcm.length;i+=2) {
        if(Math.abs(pcm.readInt16LE(i))<32) continue;
        this.signalled=true;
        this.onEvent({type:'first_signal',sequence,atMs:start+i/48});
        break;
      }
    }
    const atMs=this.nextFree;
    const timer=setTimeout(()=>{
      this.timers.delete(timer);
      this.onEvent({type:'progress',sequence,playedBytes:pcm.length,atMs});
    },Math.max(0,Math.ceil(atMs-now)));
    this.timers.add(timer);
  }
  async end() {
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,Math.ceil(this.nextFree-Date.now()))+2));
  }
  stop() {for(const timer of this.timers)clearTimeout(timer);this.timers.clear();}
}
