package com.severin.sumoer;
import org.junit.Test;
import static org.junit.Assert.*;
import java.io.*;
import java.nio.file.*;
import java.util.*;
public class CallEventJournalTest {
 @Test public void recentReconnectSnapshotIsBoundedAndOriginalJournalIsPreserved() throws Exception {
  Path dir=Files.createTempDirectory("call-reconnect-journal");
  try {CallEventJournal journal=new CallEventJournal(dir.toFile(),256);for(int i=0;i<30;i++){Map<String,Object> values=new LinkedHashMap<>();values.put("event","ws_failure");values.put("timestamp",i);journal.append(values);}
   List<String> recent=journal.recent(3);assertEquals(3,recent.size());assertTrue(recent.get(2).contains("29"));assertTrue(new File(dir.toFile(),"call-events.jsonl").exists());assertEquals(0,journal.recent(0).size());
  }finally{for(File f:dir.toFile().listFiles())Files.delete(f.toPath());Files.delete(dir);}
 }
 @Test public void secretsAndFreeTextNeverEnterJson(){Map<String,Object> f=new LinkedHashMap<>();f.put("event","ws_failure");f.put("cookie","token");f.put("url","https://secret");f.put("sessionId","private");f.put("message","private words");f.put("exception","https://host/token");f.put("httpStatus",503);String s=CallEventJournal.encode(f);assertEquals("{\"event\":\"ws_failure\",\"httpStatus\":503}\n",s);}
 @Test public void playbackDiagnosticsKeepOnlyKnownMessageTypesAndNoPayload(){
  Map<String,Object> f=new LinkedHashMap<>();f.put("code","pcm_queue_overflow");f.put("messageType","secretIdentifier");f.put("incomingBytes",480);f.put("bufferedBytes",4320000);f.put("chunkCount",9000);f.put("writtenFrames",24000L);f.put("playbackFrames",12000L);f.put("paused",false);f.put("audio","AAAA");f.put("responseId","secret");f.put("message","raw failure");
  String encoded=CallEventJournal.encode(f);assertTrue(encoded.contains("\"messageType\":\"unknown\""));assertTrue(encoded.contains("\"incomingBytes\":480"));assertFalse(encoded.contains("secret"));assertFalse(encoded.contains("AAAA"));assertFalse(encoded.contains("raw failure"));
  f.put("messageType","audio");assertTrue(CallEventJournal.encode(f).contains("\"messageType\":\"audio\""));
 }
 @Test public void playbackGapKeepsTimingAndResponseIdentifierWithoutAudio(){
  Map<String,Object> f=new LinkedHashMap<>();
  f.put("event","playback_gap");f.put("responseId","6ac50b21-c257-4a00-9a80-f66bd77208fd");
  f.put("gapStartedMonotonic",1100L);f.put("durationMs",250L);f.put("clientReceiveAfterGapMs",-200L);f.put("audio","AAAA");
  String encoded=CallEventJournal.encode(f);
  assertTrue(encoded.contains("\"responseId\":\"6ac50b21-c257-4a00-9a80-f66bd77208fd\""));
  assertTrue(encoded.contains("\"gapStartedMonotonic\":1100"));
  assertTrue(encoded.contains("\"durationMs\":250"));
  assertTrue(encoded.contains("\"clientReceiveAfterGapMs\":-200"));
  assertFalse(encoded.contains("AAAA"));
 }
 @Test public void rotationAndMirrorRemainBoundedAndIoFailureIsIsolated() throws Exception {
  Path dir=Files.createTempDirectory("call-journal-test"),mirror=Files.createTempDirectory("call-mirror-test");
  try{CallEventJournal j=new CallEventJournal(dir.toFile(),120);for(int i=0;i<100;i++)j.append(Collections.singletonMap("event","capture_restart"));j.mirror(mirror.toFile());
   for(Path d:new Path[]{dir,mirror}){File[] files=d.toFile().listFiles();assertNotNull(files);assertEquals(2,files.length);for(File f:files)assertTrue(f.length()<=120);}
   Path blocked=dir.resolve("file");Files.write(blocked,new byte[]{1});new CallEventJournal(blocked.toFile(),120).append(Collections.singletonMap("event","call_end"));
  }finally{for(Path d:new Path[]{dir,mirror}){for(File f:d.toFile().listFiles())Files.delete(f.toPath());Files.delete(d);}}
 }
}
