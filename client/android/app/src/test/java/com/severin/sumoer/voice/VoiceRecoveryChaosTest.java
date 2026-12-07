package com.severin.sumoer.voice;
import java.io.*;
import java.nio.file.Files;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;
public class VoiceRecoveryChaosTest {
 @Test public void olderReplayIsCachedBeforeNewerEndCursor()throws Exception {
  File dir=Files.createTempDirectory("voice-replay-").toFile();JSONObject config=new JSONObject().put("sessionId","s");VoiceRecovery r=new VoiceRecovery(dir,config,8);
  r.receive(new JSONObject().put("type","status").put("eventId",20));JSONObject audio=new JSONObject().put("type","audio").put("eventId",10).put("replayed",true).put("responseId","B").put("sequence",0).put("audio","AAAA");r.receive(audio);r.receive(audio);r.receive(new JSONObject().put("type","response_end").put("eventId",21).put("responseId","B"));
  r=new VoiceRecovery(dir,config,8);int count=0;for(JSONObject e:r.cached())if(e.optString("type").equals("audio"))count++;assertEquals(1,count);assertEquals(21,r.after());
 }
 @Test public void completionIncludesReliableReceiptInSameReopenedState()throws Exception {
  File dir=Files.createTempDirectory("voice-complete-").toFile();JSONObject config=new JSONObject().put("sessionId","s");VoiceRecovery r=new VoiceRecovery(dir,config,8);r.complete("r");r=new VoiceRecovery(dir,config,8);assertTrue(r.completed("r"));boolean found=false;for(String raw:r.journal.entries("out/").values())if(new JSONObject(raw).optString("type").equals("playback_complete"))found=true;assertTrue(found);
 }
 @Test public void onlyExplicitlyEndedConfirmedSiblingIsReclaimed()throws Exception {
  File dir=Files.createTempDirectory("voice-clean-").toFile();File ended=new File(dir,"ended.bin"),pending=new File(dir,"pending.bin");RecoveryJournal old=new RecoveryJournal(ended,10000);old.put("ended","true");RecoveryJournal unacked=new RecoveryJournal(pending,10000);unacked.put("out/x","{\"type\":\"utterance\"}");new RecoveryJournal(new File(dir,"new.bin"),10000).put("test","x");assertFalse(ended.exists());assertTrue(pending.exists());
 }
}
