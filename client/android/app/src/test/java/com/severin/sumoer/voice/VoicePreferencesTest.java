package com.severin.sumoer.voice;
import org.junit.Test;
import static org.junit.Assert.*;
public class VoicePreferencesTest {
 @Test public void validatesLegacyAndExtremeSettings() {
  for(Object value:new Object[]{null,0,-1,121,Long.MAX_VALUE,1.5,"20"})assertEquals(10,VoicePreferences.minutes(value));
  assertEquals(1,VoicePreferences.minutes(1));assertEquals(120,VoicePreferences.minutes(120L));
  assertEquals("sensitive",VoicePreferences.sensitivity("bogus"));
 }
 @Test public void exactIdleBoundaryAndLiveDurationDoNotResetClock() {
  assertFalse(CallIdlePolicy.expired(true,100,60099,1));assertTrue(CallIdlePolicy.expired(true,100,60100,1));
  assertFalse(CallIdlePolicy.expired(false,100,999999999,1));
  assertFalse(CallIdlePolicy.expired(true,100,120100,10));assertTrue(CallIdlePolicy.expired(true,100,120100,2));
 }
 @Test public void sameAudioRequiresSixNineThirteenFrames() {
  String[] names={"sensitive","balanced","noiseResistant"};int[] frames={6,9,13};
  for(int k=0;k<3;k++) {
   final int[] starts={0},kept={0};
   UtteranceSegmenter gate=new UtteranceSegmenter("s",new UtteranceSegmenter.Sink(){
    public void onStart(String id){starts[0]++;}
    public void onSegment(String id,byte[] pcm,boolean append,long ended){for(byte b:pcm)if(b==7)kept[0]++;}
    public void onFinalize(String id,long ended){}
   });
   gate.setSensitivity(names[k]);byte[] audio=new byte[1024];java.util.Arrays.fill(audio,(byte)7);
   for(int i=1;i<frames[k];i++)gate.push(audio,.9f,i*32);
   assertEquals(names[k],0,starts[0]);gate.push(audio,.9f,frames[k]*32);assertEquals(names[k],1,starts[0]);
   for(int i=1;i<=23;i++)gate.push(new byte[1024],0,(frames[k]+i)*32);
   assertEquals(frames[k]*1024,kept[0]);
  }
 }
 @Test public void livePolicyUpdateDoesNotTruncateSentence() {
  final int[] segments={0},finals={0};
  UtteranceSegmenter gate=new UtteranceSegmenter("s",new UtteranceSegmenter.Sink(){
   public void onStart(String id){}
   public void onSegment(String id,byte[] pcm,boolean append,long ended){segments[0]++;}
   public void onFinalize(String id,long ended){finals[0]++;}
  });
  for(int i=1;i<=6;i++)gate.push(new byte[1024],.65f,i*32);
  gate.setSensitivity("noiseResistant");
  for(int i=7;i<=40;i++)gate.push(new byte[1024],.65f,i*32);
  assertTrue(segments[0]>0);assertEquals(0,finals[0]);
 }
}
