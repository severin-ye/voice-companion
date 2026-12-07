package com.severin.sumoer.voice;
import java.io.File;
import java.nio.file.Files;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;
public class VoiceRecoveryTest {
 @Test public void acknowledgedPartialCaptureIsFinalizedAfterReopen()throws Exception {
  File dir=Files.createTempDirectory("voice-partial-").toFile();JSONObject config=new JSONObject().put("sessionId","s").put("recoveryScope","opaque");
  VoiceRecovery r=new VoiceRecovery(dir,config,8);
  JSONObject greeting=r.stage(new JSONObject().put("type","greeting"));r.ack(greeting.getString("deliveryId"));
  JSONObject chunk=r.stage(new JSONObject().put("type","utterance").put("utteranceId","s:7").put("chunkIndex",3).put("audio","AAAA"));r.ack(chunk.getString("deliveryId"));
  r=new VoiceRecovery(dir,config,8);assertTrue(r.greeted());assertEquals(4,r.interruptedCapture().getInt("chunkCount"));assertFalse(r.interruptedCapture().has("audio"));
  r.stage(r.interruptedCapture());assertNull(new VoiceRecovery(dir,config,8).interruptedCapture());
 }
 @Test public void receiveIsNotPlaybackAndCancellationSurvivesReopen()throws Exception {
  File dir=Files.createTempDirectory("voice-output-").toFile();JSONObject config=new JSONObject().put("sessionId","s");VoiceRecovery r=new VoiceRecovery(dir,config,8);
  JSONObject audio=new JSONObject().put("type","audio").put("eventId",1).put("responseId","r").put("sequence",0).put("audio","AAAA");
  assertTrue(r.receive(audio));assertFalse(r.receive(audio));assertEquals(0,r.playback().length());
  r.progress("r",0,2);r.cancel("r");r=new VoiceRecovery(dir,config,8);
  assertTrue(r.cancelled("r"));assertEquals(0,r.cached().size());assertEquals(2,r.playback().getInt("playedBytes"));assertEquals(1,r.after());
 }
}
