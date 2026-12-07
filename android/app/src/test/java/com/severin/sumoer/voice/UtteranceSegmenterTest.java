package com.severin.sumoer.voice;

import org.junit.Test;
import static org.junit.Assert.*;
import java.io.ByteArrayOutputStream;
import java.util.*;

public class UtteranceSegmenterTest {
    private static final class Recording implements UtteranceSegmenter.Sink {
        List<String> starts=new ArrayList<>(), finals=new ArrayList<>();
        List<byte[]> segments=new ArrayList<>(); List<Boolean> appends=new ArrayList<>();
        List<String> ids=new ArrayList<>(); long now=10000;
        UtteranceSegmenter gate=new UtteranceSegmenter("session",this);
        public void onStart(String id) { starts.add(id); }
        public void onSegment(String id,byte[] audio,boolean append,long endedAt) { assertTrue(endedAt>0); ids.add(id); segments.add(audio); appends.add(append); }
        public void onFinalize(String id,long endedAt) { finals.add(id); }
        void push(int count,float probability,byte marker) { for(int i=0;i<count;i++) { byte[] frame=new byte[1024]; Arrays.fill(frame,marker); now+=32; gate.push(frame,probability,now); } }
    }
    @Test public void loudNoiseWithoutModelEvidenceNeverStarts() {
        Recording r=new Recording(); r.push(2000,.59f,(byte)127);
        assertTrue(r.starts.isEmpty()); assertTrue(r.segments.isEmpty()); assertTrue(r.finals.isEmpty());
    }
    @Test public void isolatedPositiveFramesNeverInterrupt() {
        Recording r=new Recording(); for(int i=0;i<30;i++) { r.push(5,.95f,(byte)1); r.push(1,.1f,(byte)2); }
        assertTrue(r.starts.isEmpty());
    }
    @Test public void confirmedOnsetKeepsExactlyHalfSecondPrefixAndWholeSpeech() {
        Recording r=new Recording(); r.push(30,0,(byte)3); r.push(6,.9f,(byte)7);
        assertEquals(1,r.starts.size()); r.push(22,0,(byte)0);
        assertEquals(1,r.segments.size()); byte[] segment=r.segments.get(0);
        assertEquals(16000+1024+22*1024,segment.length);
        int speech=0; for(byte b:segment) if(b==7) speech++;
        assertEquals(6*1024,speech); assertTrue(r.finals.isEmpty());
        r.gate.tick(r.now+500); assertEquals(r.starts,r.finals);
    }
    @Test public void continuationUsesAppendAndSameLogicalTurnWithoutDroppingPrefix() {
        Recording r=new Recording(); r.push(10,.9f,(byte)1); r.push(22,0,(byte)0);
        r.push(7,0,(byte)2); r.push(10,.9f,(byte)3); r.push(22,0,(byte)0); r.gate.tick(r.now+500);
        assertEquals(2,r.segments.size()); assertEquals(Arrays.asList(false,true),r.appends);
        assertEquals(r.ids.get(0),r.ids.get(1)); assertEquals(1,r.finals.size());
        int continuedPrefix=0; for(byte b:r.segments.get(1)) if(b==2) continuedPrefix++;
        assertEquals(7*1024,continuedPrefix);
    }
    @Test public void onsetNearContinuationDeadlineGetsOnlyOneBoundedGrace() {
        Recording r=new Recording(); r.push(10,.9f,(byte)1); r.push(22,0,(byte)0); r.push(14,0,(byte)0);
        r.push(2,.9f,(byte)2); assertTrue(r.finals.isEmpty());
        r.push(4,.9f,(byte)2); assertEquals(2,r.starts.size()); assertTrue(r.finals.isEmpty());
        r.push(22,0,(byte)0); r.gate.tick(r.now+500); assertEquals(1,r.finals.size());
    }
    @Test public void continuousSpeechIsBoundedAndEveryFrameIsPreserved() {
        Recording r=new Recording(); r.push(4000,.9f,(byte)9); r.push(22,0,(byte)0); r.gate.tick(r.now+500);
        assertTrue(r.finals.size()>=2); long speech=0;
        for(byte[] part:r.segments) { assertTrue(part.length<=480000+1024); for(byte b:part) if(b==9) speech++; }
        assertEquals(4000L*1024,speech);
    }
    @Test public void disconnectClearNeverReplaysPrivateAudio() {
        Recording r=new Recording(); r.push(100,.9f,(byte)99); r.gate.clear(); r.push(10,.9f,(byte)1); r.push(22,0,(byte)0); r.gate.tick(r.now+500);
        for(byte[] part:r.segments) for(byte b:part) assertNotEquals(99,b);
        assertEquals(1,r.finals.size());
    }
}
