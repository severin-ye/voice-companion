import {expect, it, vi} from 'vitest';
import {SilentPcmSink} from '../scripts/paired-voice-silent-sink.js';
it('timestamps a non-silent sample queued behind silence and acknowledges each chunk at PCM speed', async()=>{
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1000); const events:any[]=[];
    const sink=new SilentPcmSink(e=>events.push(e));
    sink.append(Buffer.alloc(4800),0);
    const pcm=Buffer.alloc(4800); pcm.writeInt16LE(1000,2400);sink.append(pcm,1);
    expect(events).toEqual([{type:'first_signal',sequence:1,atMs:1150}]);
    await vi.advanceTimersByTimeAsync(100);
    expect(events.at(-1)).toMatchObject({type:'progress',sequence:0,atMs:1100});
    await vi.advanceTimersByTimeAsync(100);
    expect(events.at(-1)).toMatchObject({type:'progress',sequence:1,atMs:1200});
    sink.stop();
  } finally {vi.useRealTimers();}
});
