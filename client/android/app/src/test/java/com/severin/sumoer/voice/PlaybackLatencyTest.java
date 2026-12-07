package com.severin.sumoer.voice;
import org.junit.Test;
import static org.junit.Assert.*;

public class PlaybackLatencyTest {
    @Test public void unmeasurableReplacementCannotLeaveOldTimingAlive(){
        PlaybackLatency timing=new PlaybackLatency();timing.voice("u1",1000);timing.bind("u1","r1");
        timing.bind("legacy","r2");assertNull(timing.played("r1",5000));
    }
    @Test public void monotonicDurationNeverUsesServerOrWallClockAndOnlyReportsOnce(){
        PlaybackLatency timing=new PlaybackLatency();timing.voice("u",1000);timing.bind("u","r");
        assertEquals(Long.valueOf(4400),timing.played("r",5400));assertNull(timing.played("r",5500));
    }
    @Test public void lateBindingOrReceiptCannotReplaceNewerResponse(){
        PlaybackLatency timing=new PlaybackLatency();timing.voice("old",1000);timing.voice("new",3000);
        timing.bind("new","r2");timing.bind("old","r1");
        assertNull(timing.played("r1",6000));assertEquals(Long.valueOf(3000),timing.played("r2",6000));
    }
    @Test public void cancelledAndLegacyMissingClocksNeverGenerateDuration(){
        PlaybackLatency timing=new PlaybackLatency();timing.voice("u",-1);timing.bind("u","r");assertNull(timing.played("r",5000));
        timing.voice("v",1000);timing.bind("v","s");timing.retire("s");assertNull(timing.played("s",5000));
    }
    @Test public void segmenterReportsLastHumanFrameAndPreservesLegacyTailEnd(){
        long[] times={-1,-1};
        UtteranceSegmenter gate=new UtteranceSegmenter("s",new UtteranceSegmenter.Sink(){
            public void onStart(String id){}
            public void onLastVoice(String id,long at){times[0]=at;}
            public void onSegment(String id,byte[] p,boolean a,long at){times[1]=at;}
            public void onFinalize(String id,long at){}
        });
        for(int i=1;i<=30;i++)gate.push(new byte[1024],i<=8?.9f:0,900000+i*32,1000+i*32);
        assertEquals(1256,times[0]);assertEquals(900960,times[1]);
    }
}
