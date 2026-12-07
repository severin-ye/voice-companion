package com.severin.sumoer.voice;
import org.junit.Test;
import static org.junit.Assert.*;
import java.io.ByteArrayOutputStream;
import java.util.*;
public class PcmPlayerTest {
 @Test public void gainChangeAffectsAlreadyQueuedSpeechAndKeepsSource(){
  Output out=new Output();Receipts r=new Receipts();PcmPlayer p=new PcmPlayer(r,out,false);
  byte[] original=SpeechGainTest.pcm(1000,-1000,2000,-2000);byte[] before=original.clone();
  p.enqueue("r",0,original);p.pause("r");p.setSpeechVolume(3);p.pump();assertEquals(0,out.bytes.size());
  p.resume();p.pump();assertArrayEquals(SpeechGainTest.pcm(3000,-3000,6000,-6000),out.bytes.toByteArray());
  assertArrayEquals(before,original);assertTrue(r.events.isEmpty());p.close();
 }
 @Test public void muteStillAdvancesHardwareReceiptsAndCompletes(){
  Output out=new Output();Receipts r=new Receipts();PcmPlayer p=new PcmPlayer(r,out,false);
  p.enqueue("r",7,SpeechGainTest.pcm(32767,-32768,12345,-12345));p.end("r");p.setSpeechVolume(0);p.pump();
  assertArrayEquals(new byte[8],out.bytes.toByteArray());assertTrue(r.events.isEmpty());
  out.played=2;p.pump();assertEquals(4,r.progress);assertFalse(r.events.contains("playback_complete"));
  out.played=4;p.pump();assertTrue(r.events.contains("playback_complete"));p.close();
 }
 @Test public void partialRetriesUseOriginalPcmAndLiveGain(){
  Output out=new Output(){public int write(byte[] b,int o,int n){if(calls++==0){bytes.write(b,o,2);return 2;}if(zero)return 0;int count=Math.min(2,n);bytes.write(b,o,count);return count;}};
  out.zero=true;Receipts r=new Receipts();PcmPlayer p=new PcmPlayer(r,out,false);
  byte[] pcm=SpeechGainTest.pcm(1000,2000,-3000,4000);p.enqueue("r",0,pcm);p.end("r");p.setSpeechVolume(3);p.pump();
  assertArrayEquals(SpeechGainTest.pcm(3000),out.bytes.toByteArray());
  p.setSpeechVolume(.5);out.zero=false;p.pump();
  assertArrayEquals(SpeechGainTest.pcm(3000,1000,-1500,2000),out.bytes.toByteArray());
  assertArrayEquals(SpeechGainTest.pcm(1000,2000,-3000,4000),pcm);
  assertTrue(r.events.isEmpty());out.played=4;p.pump();assertEquals(8,r.progress);assertTrue(r.events.contains("playback_complete"));p.close();
 }
 @Test public void gainScratchWritesStayBoundedAlignedAndInvalidGainUsesUnity(){
  Output out=new Output(){public int write(byte[] b,int o,int n){assertTrue(n<=4096);assertEquals(0,n&1);assertEquals(0,o&1);return super.write(b,o,n);}};
  PcmPlayer p=new PcmPlayer(new Receipts(),out,false);byte[] pcm=new byte[48000];java.util.Arrays.fill(pcm,(byte)5);
  p.enqueue("r",0,pcm);p.setSpeechVolume(3);p.pump();assertEquals(16384,out.bytes.size());p.cancel();out.bytes.reset();
  p.setSpeechVolume(Double.NaN);p.enqueue("next",0,pcm);p.pump();assertArrayEquals(java.util.Arrays.copyOf(pcm,16384),out.bytes.toByteArray());p.close();
 }
 static class Output implements PcmPlayer.AudioOutput {
  ByteArrayOutputStream bytes=new ByteArrayOutputStream();long played;int max=Integer.MAX_VALUE;boolean zero,paused;int calls;
  public int write(byte[] b,int o,int n){calls++;if(zero)return 0;int count=Math.min(n,max);bytes.write(b,o,count);return count;}
  public long head(){return played;}public void pause(){paused=true;}public void play(){paused=false;}
  public void flush(){played=0;}public void release(){}public int deviceType(){return 0;}
 }
 static class Receipts implements PcmPlayer.Sink {
  List<String> events=new ArrayList<>();List<Map<String,Object>> gaps=new ArrayList<>();int progress;
  public void receipt(String t,String r,int s,int b){events.add(t);if(t.equals("playback_progress"))progress+=b;}
  public void gap(Map<String,Object> fields){gaps.add(fields);}
  public void failed(){fail("unexpected worker failure");}
 }
 private static final class GapScenario {
  final Output output=new Output();
  final Receipts receipts=new Receipts();
  final PcmPlayer player=new PcmPlayer(receipts,output,false);
  void queue(int sequence,int segment,long at,long ready,long sent,long synthesis,String epoch) {
   player.enqueue("r",sequence,new byte[960],segment,at,ready,sent,synthesis,epoch,1);
  }
  void tick(long at,long head){output.played=head;player.pump(at);}
  void start() {
   queue(10,2,900,700,735,10,"first");
   tick(950,0);tick(990,120);tick(1000,480);
  }
 }
 @Test public void playbackGapStartsAtDrainAndClosesOnRealHardwareProgress() {
  GapScenario scenario=new GapScenario();scenario.start();
  scenario.queue(11,3,1210,930,990,180,"first");
  scenario.tick(1220,480);scenario.tick(1240,480);
  assertTrue(scenario.receipts.gaps.isEmpty());
  scenario.tick(1250,490);scenario.tick(1260,520);
  assertEquals(1,scenario.receipts.gaps.size());
  Map<String,Object> gap=scenario.receipts.gaps.get(0);
  assertEquals("r",gap.get("responseId"));
  assertEquals("buffer_empty",gap.get("code"));
  assertEquals(250L,gap.get("durationMs"));
  assertEquals(1000L,gap.get("gapStartedMonotonic"));
  assertEquals(1250L,gap.get("monotonic"));
  assertEquals(10,gap.get("previousSequence"));
  assertEquals(11,gap.get("sequence"));
  assertEquals(2,gap.get("previousSegmentSequence"));
  assertEquals(3,gap.get("segmentSequence"));
  assertEquals(20L,gap.get("previousChunkMs"));
  assertEquals(230L,gap.get("serverReadyGapMs"));
  assertEquals(255L,gap.get("serverSendGapMs"));
  assertEquals(60L,gap.get("senderWaitMs"));
  assertEquals(180L,gap.get("serverSynthesisWaitMs"));
  assertEquals(310L,gap.get("clientReceiveGapMs"));
  assertEquals(210L,gap.get("clientReceiveAfterGapMs"));
  scenario.player.close();
 }
 @Test public void shortGapInitialBufferAndNormalEndDoNotReport() {
  GapScenario scenario=new GapScenario();
  scenario.queue(10,2,900,700,735,10,"first");
  scenario.tick(950,0);scenario.tick(1300,0);scenario.tick(1350,480);
  scenario.queue(11,2,1390,930,990,180,"first");
  scenario.tick(1410,480);scenario.tick(1440,960);scenario.tick(1800,960);
  scenario.player.end("r");scenario.tick(1820,960);
  assertTrue(scenario.receipts.gaps.isEmpty());
  assertTrue(scenario.receipts.events.contains("playback_complete"));
  scenario.player.close();
 }
 @Test public void pauseCancellationFocusAndCachedAudioCannotCloseGap() {
  GapScenario paused=new GapScenario();paused.start();
  paused.player.pause("r");
  paused.queue(11,2,1100,930,990,180,"first");
  paused.tick(1290,480);paused.player.resume();
  paused.tick(1300,480);paused.tick(1320,960);
  assertTrue(paused.receipts.gaps.isEmpty());
  paused.player.close();
  GapScenario cancelled=new GapScenario();cancelled.start();
  cancelled.player.cancel();cancelled.player.enqueue("new",0,new byte[960],1,1250,930,990,180,"first",1);
  cancelled.tick(1280,0);cancelled.tick(1300,480);
  assertTrue(cancelled.receipts.gaps.isEmpty());
  cancelled.player.close();
  GapScenario focus=new GapScenario();focus.start();
  focus.player.focusLost(true);focus.player.focusLost(false);
  focus.queue(11,2,1190,930,990,180,"first");
  focus.tick(1250,0);focus.tick(1270,480);
  assertTrue(focus.receipts.gaps.isEmpty());
  focus.player.close();
  GapScenario replay=new GapScenario();replay.start();
  replay.player.enqueue("r",11,new byte[960]);
  replay.tick(1250,480);replay.tick(1270,960);
  assertTrue(replay.receipts.gaps.isEmpty());
  replay.player.close();
 }
 @Test public void stalledHeadWithBufferedAudioAndChangedEpochHasNoServerTiming() {
  GapScenario stalled=new GapScenario();
  stalled.queue(10,2,900,700,735,10,"first");stalled.queue(11,3,910,730,750,20,"second");
  stalled.tick(950,0);stalled.tick(1000,120);stalled.tick(1020,120);stalled.tick(1230,120);
  stalled.tick(1250,500);
  Map<String,Object> gap=stalled.receipts.gaps.get(0);
  assertEquals("playback_head_stalled",gap.get("code"));
  assertEquals(250L,gap.get("durationMs"));
  assertEquals(10,gap.get("previousSequence"));
  assertEquals(10,gap.get("sequence"));
  assertEquals(-100L,gap.get("clientReceiveAfterGapMs"));
  assertFalse(gap.containsKey("serverReadyGapMs"));
  stalled.player.close();
  GapScenario changedEpoch=new GapScenario();changedEpoch.start();
  changedEpoch.queue(11,3,1210,930,990,180,"second");
  changedEpoch.tick(1220,480);changedEpoch.tick(1250,490);
  Map<String,Object> epochGap=changedEpoch.receipts.gaps.get(0);
  assertEquals(310L,epochGap.get("clientReceiveGapMs"));
  assertFalse(epochGap.containsKey("serverReadyGapMs"));
  assertFalse(epochGap.containsKey("serverSynthesisWaitMs"));
  changedEpoch.player.close();
 }
 @Test public void smallPacketsDrainAtProducerRateAndOnlyHardwareHeadReceipts(){
  Output out=new Output();Receipts receipts=new Receipts();PcmPlayer p=new PcmPlayer(receipts,out,false);
  for(int i=0;i<10;i++)p.enqueue("r",i,new byte[480]);p.end("r");p.pump();
  assertEquals("One 20ms tick must drain multiple packets",4800,out.bytes.size());assertTrue(receipts.events.isEmpty());
  out.played=2400;p.pump();assertEquals(4800,receipts.progress);assertTrue(receipts.events.contains("playback_complete"));p.close();
 }
 @Test public void newResponseClearsOldQueueBeforeLimitCheck(){
  PcmPlayer p=new PcmPlayer(new Receipts(),new Output(),false);p.enqueue("old",0,new byte[4320000]);p.enqueue("new",0,new byte[480]);p.close();
 }
 @Test public void identicalPcmAcross480960And4096Packets(){
  byte[] pcm=new byte[48000];for(int i=0;i<pcm.length;i++)pcm[i]=(byte)i;
  for(int size:new int[]{480,960,4096}){
   Output out=new Output();Receipts r=new Receipts();PcmPlayer p=new PcmPlayer(r,out,false);
   for(int at=0,seq=0;at<pcm.length;at+=size,seq++)p.enqueue("r",seq,Arrays.copyOfRange(pcm,at,Math.min(pcm.length,at+size)));
   p.end("r");for(int tick=0;tick<10;tick++)p.pump();assertArrayEquals(pcm,out.bytes.toByteArray());assertTrue(r.events.isEmpty());
   out.played=pcm.length/2;p.pump();assertEquals(pcm.length,r.progress);p.close();
  }
 }
 @Test public void partialAndZeroWritesDoNotLosePcmOrInventReceipts(){
  Output out=new Output();out.max=120;out.zero=true;Receipts r=new Receipts();PcmPlayer p=new PcmPlayer(r,out,false);
  byte[] pcm=new byte[960];Arrays.fill(pcm,(byte)42);p.enqueue("r",0,pcm);p.end("r");p.pump();assertEquals(1,out.calls);assertTrue(r.events.isEmpty());
  out.zero=false;p.pump();assertArrayEquals(pcm,out.bytes.toByteArray());assertTrue(r.events.isEmpty());
  out.played=240;p.pump();assertEquals(480,r.progress);assertFalse(r.events.contains("playback_complete"));
  out.played=480;p.pump();assertTrue(r.events.contains("playback_complete"));p.close();
 }
 @Test public void pauseFocusAndCancelKeepFences(){
  Output out=new Output();Receipts r=new Receipts();PcmPlayer p=new PcmPlayer(r,out,false);
  p.enqueue("r",0,new byte[960]);p.pause("r");p.pump();assertEquals(0,out.bytes.size());
  p.resume();p.pump();out.played=120;p.pause("r");assertEquals(240,r.progress);
  p.focusLost(true);p.resume();p.enqueue("r",1,new byte[480]);p.pump();assertEquals(960,out.bytes.size());
  p.focusLost(false);p.enqueue("r",2,new byte[480]);p.cancel();p.pump();assertEquals(960,out.bytes.size());
  assertFalse(r.events.contains("playback_complete"));p.close();p.pump();
 }
 @Test public void safetyLimitAlignmentAndPumpBudgetStayBounded(){
  Output out=new Output();PcmPlayer p=new PcmPlayer(new Receipts(),out,false);p.enqueue("r",0,new byte[4320000]);
  try{p.enqueue("r",1,new byte[2]);fail("overflow");}catch(PcmPlayer.Failure f){assertEquals("pcm_queue_overflow",f.code);}
  try{p.enqueue("r",1,new byte[1]);fail("alignment");}catch(PcmPlayer.Failure f){assertEquals("pcm_alignment",f.code);}
  p.pump();assertEquals(16384,out.bytes.size());p.close();
 }
 @Test public void twentyMinutesOf100SmallPacketsPerSecondDoesNotAccumulate(){
  Output out=new Output(){public int write(byte[] b,int o,int n){calls++;return n;}};
  PcmPlayer p=new PcmPlayer(new Receipts(),out,false);
  for(int tick=0;tick<60000;tick++){p.enqueue("r",-1,new byte[480]);p.enqueue("r",-1,new byte[480]);p.pump();out.played+=480;}
  p.end("r");p.pump();assertFalse(p.active());p.close();
 }
 @Test public void writeFailuresAreClassifiedAndTinyPartialWritesYieldTheLock(){
  Output out=new Output();out.max=2;PcmPlayer p=new PcmPlayer(new Receipts(),out,false);p.enqueue("r",0,new byte[960]);p.pump();assertEquals(64,out.calls);assertEquals(128,out.bytes.size());p.cancel();p.close();
  for(int result:new int[]{-3,1,1000}){
   Output broken=new Output(){public int write(byte[] b,int o,int n){return result;}};
   PcmPlayer player=new PcmPlayer(new Receipts(),broken,false);player.enqueue("r",0,new byte[480]);
   try{player.pump();fail("bad output result");}catch(PcmPlayer.Failure f){assertEquals(result<0?"audio_write_failed":"audio_write_invalid_count",f.code);}player.close();
  }
 }
}
