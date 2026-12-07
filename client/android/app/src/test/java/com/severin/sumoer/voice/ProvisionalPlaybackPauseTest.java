package com.severin.sumoer.voice;
import org.junit.Test;
import static org.junit.Assert.*;
public class ProvisionalPlaybackPauseTest {
 @Test public void captureHasNoRecognitionDeadline() {
  ProvisionalPlaybackPause p=new ProvisionalPlaybackPause();p.begin("r","u");
  assertEquals(-1,p.remaining("r","u",3200));assertEquals(-1,p.remaining("r","u",120000));
  assertEquals(10000,p.finalized("r","u",120000));
  assertEquals(1000,p.remaining("r","u",129000));assertEquals(0,p.remaining("r","u",130000));
  assertTrue(p.release("r","u"));assertFalse(p.release("r","u"));
 }
 @Test public void rejectingOrTimingOutOldCandidateCannotResumeCurrentCapture() {
  ProvisionalPlaybackPause p=new ProvisionalPlaybackPause();p.begin("r","old");p.finalized("r","old",100);p.begin("r","current");
  assertEquals(0,p.remaining("r","old",10100));assertFalse(p.release("r","old"));
  assertEquals(-1,p.remaining("r","current",20000));assertTrue(p.release("r","current"));
 }
 @Test public void resumedLogicalTurnReturnsToCaptureWithoutExtendingOtherCandidates() {
  ProvisionalPlaybackPause p=new ProvisionalPlaybackPause();p.begin("r","a");p.finalized("r","a",1000);p.begin("r","b");p.finalized("r","b",2000);p.begin("r","b");
  assertEquals(-1,p.remaining("r","b",15000));assertEquals(0,p.remaining("r","a",15000));assertFalse(p.release("r","a"));
  assertEquals(10000,p.finalized("r","b",16000));assertEquals(1000,p.remaining("r","b",25000));assertTrue(p.release("r","b"));
 }
 @Test public void cancelledOrLateCandidateCannotResumeANewerReply() {
  ProvisionalPlaybackPause p=new ProvisionalPlaybackPause();p.begin("old","a");p.finalized("old","a",0);assertTrue(p.clear("old"));p.begin("new","b");
  assertFalse(p.release("old","a"));assertFalse(p.clear("old"));assertEquals(-1,p.finalized("old","a",2000));
  assertEquals(-1,p.remaining("new","b",20000));assertTrue(p.release("new","b"));
 }
 @Test public void resetReleasesCaptureStateWithoutALateResume() {
  ProvisionalPlaybackPause p=new ProvisionalPlaybackPause();p.begin("r","u");p.reset();assertFalse(p.release("r","u"));assertEquals(-1,p.finalized("r","u",0));
 }
}
