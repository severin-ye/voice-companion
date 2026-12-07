package com.severin.sumoer.voice;
import java.io.ByteArrayOutputStream;
import java.util.*;
import org.junit.Test;
import static org.junit.Assert.*;
/** Production segmenter + pause policy; synthetic PCM/sample clock, no device/API. */
public class AndroidBargeInCompositionTest {
 private static final class Call implements UtteranceSegmenter.Sink {
  final ProvisionalPlaybackPause pause=new ProvisionalPlaybackPause();
  final UtteranceSegmenter segmenter=new UtteranceSegmenter("synthetic",this);
  final Map<String,String> candidates=new LinkedHashMap<>();
  final List<String> starts=new ArrayList<>(), finals=new ArrayList<>();
  final ByteArrayOutputStream sent=new ByteArrayOutputStream();
  long now,firstUpload=-1;int resumes,uploads;String response="reply";boolean paused;
  public void onStart(String id) {starts.add(id);candidates.put(id,response);pause.begin(response,id);paused=true;}
  public void onSegment(String id,byte[] pcm,boolean append,long endedAt) {uploads++;if(firstUpload<0)firstUpload=now;sent.write(pcm,0,pcm.length);}
  public void onFinalize(String id,long endedAt) {finals.add(id);pause.finalized(candidates.get(id),id,now);}
  void push(int count,float probability,byte marker) {for(int i=0;i<count;i++){now+=32;byte[] pcm=new byte[1024];Arrays.fill(pcm,marker);segmenter.push(pcm,probability,now);expire();}}
  void expire() {for(String id:new ArrayList<>(candidates.keySet()))if(pause.remaining(candidates.get(id),id,now)==0)reject(id);}
  void reject(String id) {String r=candidates.remove(id);if(r!=null && pause.release(r,id) && r.equals(response)){paused=false;resumes++;}}
  void confirm(String id) {String r=candidates.remove(id);pause.clear(r);response=null;paused=false;}
  long marked(byte marker) {long n=0;for(byte b:sent.toByteArray())if(b==marker)n++;return n;}
  void advance(long ms) {now+=ms;expire();}
 }
 @Test public void continuousThreeSecondSpeechNeverResumesBeforeUploadOrFinalize() {
  Call c=new Call();c.push(100,.95f,(byte)7);assertTrue(c.paused);assertEquals(0,c.resumes);assertTrue(c.uploads>0);assertTrue(c.finals.isEmpty());
  c.push(45,0,(byte)0);assertEquals(1,c.finals.size());assertEquals(192,c.firstUpload);assertTrue(c.paused);assertEquals(100*1024,c.marked((byte)7));
  c.advance(9000);assertTrue(c.paused);assertEquals(0,c.resumes);c.reject(c.finals.get(0));assertFalse(c.paused);assertEquals(1,c.resumes);
 }
 @Test public void shortSpeechWaitsForSlowAsrThenConfirmedReplyCannotResume() {
  Call c=new Call();c.push(12,.95f,(byte)7);c.push(40,0,(byte)0);assertEquals(1,c.finals.size());assertEquals(12*1024,c.marked((byte)7));
  c.advance(9000);assertTrue(c.paused);assertEquals(0,c.resumes);String id=c.finals.get(0);c.confirm(id);c.advance(20000);c.reject(id);assertNull(c.response);assertEquals(0,c.resumes);
 }
 @Test public void continuationUsesOneLogicalCandidateAndKeepsEverySpeechByte() {
  Call c=new Call();c.push(10,.95f,(byte)7);c.push(29,0,(byte)0);c.push(100,.95f,(byte)9);
  assertEquals(2,c.starts.size());assertEquals(c.starts.get(0),c.starts.get(1));assertTrue(c.finals.isEmpty());assertTrue(c.paused);assertEquals(0,c.resumes);
  c.push(40,0,(byte)0);assertEquals(1,c.finals.size());assertEquals(10*1024,c.marked((byte)7));assertEquals(100*1024,c.marked((byte)9));c.advance(10000);assertFalse(c.paused);assertEquals(1,c.resumes);
 }
 @Test public void oldCandidateTimeoutCannotResumeASecondSentenceBeingCaptured() {
  Call c=new Call();c.push(12,.95f,(byte)7);c.push(40,0,(byte)0);String old=c.finals.get(0);c.push(350,.95f,(byte)9);
  assertFalse(c.candidates.containsKey(old));assertEquals(0,c.resumes);assertTrue(c.paused);c.push(40,0,(byte)0);assertEquals(2,c.finals.size());assertEquals(350*1024,c.marked((byte)9));c.reject(c.finals.get(1));assertEquals(1,c.resumes);
 }
 @Test public void captureRecoveryHasFiniteReleaseAndDoesNotFinalizeUnfinishedPcm() {
  Call c=new Call();c.push(100,.95f,(byte)7);String unfinished=c.segmenter.clear();c.reject(unfinished);
  assertEquals(1,c.resumes);assertFalse(c.paused);int uploads=c.uploads;assertTrue(uploads>0);assertTrue(c.finals.isEmpty());
  c.advance(130000);c.segmenter.tick(c.now);assertEquals(uploads,c.uploads);assertTrue(c.finals.isEmpty());assertEquals(1,c.resumes);
 }
 @Test public void turnLimitFinalizesContinuousSpeechWithoutLosingPcm() {
  Call c=new Call();c.push(3756,.95f,(byte)7);assertEquals(1,c.finals.size());assertTrue(c.paused);
  c.push(45,0,(byte)0);c.advance(10000);assertEquals(1,c.resumes);assertFalse(c.paused);assertEquals(3756*1024,c.marked((byte)7));
 }
}
