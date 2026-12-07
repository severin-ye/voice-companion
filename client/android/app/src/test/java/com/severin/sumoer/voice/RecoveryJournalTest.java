package com.severin.sumoer.voice;
import java.io.File;
import java.nio.file.Files;
import org.junit.Test;
import static org.junit.Assert.*;
public class RecoveryJournalTest {
 @Test public void diskReopenKeepsOrderAndNeverReusesDeliveryId()throws Exception {
  File dir=Files.createTempDirectory("sumoer-voice").toFile(),file=new File(dir,"call.bin");
  RecoveryJournal j=new RecoveryJournal(file,10000);String first=j.nextId();j.put("out/"+first,"audio");String second=j.nextId();j.put("out/"+second,"finalize");
  j=new RecoveryJournal(file,10000);assertEquals(2,j.entries("out/").size());assertEquals("audio",j.entries("out/").values().iterator().next());
  j.put("out/"+first,null);j.put("out/"+first,null);assertEquals("finalize",j.get("out/"+second));assertNotEquals(first,j.nextId());file.delete();dir.delete();
 }
 @Test public void capacityFailureDoesNotReplacePreviousFile()throws Exception {
  File dir=Files.createTempDirectory("sumoer-full").toFile(),file=new File(dir,"call.bin");RecoveryJournal j=new RecoveryJournal(file,256);j.put("saved","yes");
  try{j.put("huge",new String(new char[1024]));fail();}catch(IllegalStateException expected){}
  assertEquals("yes",new RecoveryJournal(file,256).get("saved"));file.delete();dir.delete();
 }
 @Test public void siblingTransactionHistoryDoesNotConsumeLiveCapacity()throws Exception {
  File dir=Files.createTempDirectory("sumoer-history-").toFile(),oldFile=new File(dir,"old.bin");
  try {
   RecoveryJournal old=new RecoveryJournal(oldFile,4096);old.put("out/pending","{\"type\":\"utterance\",\"audio\":\"AAAA\"}");
   for(int i=0;i<8;i++){old.put("temporary",new String(new char[600]));old.put("temporary",null);}
   assertTrue(oldFile.length()>4096);
   new RecoveryJournal(new File(dir,"new.bin"),4096).put("saved","yes");
   assertEquals("{\"type\":\"utterance\",\"audio\":\"AAAA\"}",new RecoveryJournal(oldFile,4096).get("out/pending"));
  }finally{for(File f:dir.listFiles())f.delete();dir.delete();}
 }
 @Test public void loweringCapacityStillAllowsAcknowledgedDataToBeRemoved()throws Exception {
  File dir=Files.createTempDirectory("sumoer-shrink-").toFile(),file=new File(dir,"call.bin");
  try {
   RecoveryJournal old=new RecoveryJournal(file,4096);old.put("out/a",new String(new char[600]));old.put("out/b",new String(new char[600]));
   RecoveryJournal limited=new RecoveryJournal(file,256);limited.put("out/a",null);limited.put("out/b",null);
   assertTrue(new RecoveryJournal(file,256).entries("out/").isEmpty());
  }finally{for(File f:dir.listFiles())f.delete();dir.delete();}
 }
 @Test public void pendingSiblingContentStillCountsAndIsNeverDropped()throws Exception {
  File dir=Files.createTempDirectory("sumoer-pending-").toFile(),file=new File(dir,"old.bin");
  try {
   RecoveryJournal old=new RecoveryJournal(file,4096);String audio="{\"type\":\"utterance\",\"audio\":\""+"A".repeat(1000)+"\"}";old.put("out/pending",audio);
   RecoveryJournal limited=new RecoveryJournal(new File(dir,"new.bin"),256);
   try{limited.put("out/new","audio");fail();}catch(IllegalStateException expected){}
   assertEquals(audio,new RecoveryJournal(file,4096).get("out/pending"));
  }finally{for(File f:dir.listFiles())f.delete();dir.delete();}
 }
 @Test public void unparseableSiblingIsPreservedAndConservativelyCounted()throws Exception {
  File dir=Files.createTempDirectory("sumoer-unknown-").toFile(),file=new File(dir,"unknown.bin");
  try {
   byte[] unknown=new byte[512];unknown[0]=0x53;unknown[1]=0x56;unknown[2]=0x4a;unknown[3]=0x31;
   for(int i=4;i<8;i++)unknown[i]=(byte)0xff;Files.write(file.toPath(),unknown);
   try{new RecoveryJournal(new File(dir,"new.bin"),256).put("saved","yes");fail();}catch(IllegalStateException expected){}
   assertArrayEquals(unknown,Files.readAllBytes(file.toPath()));
  }finally{for(File f:dir.listFiles())f.delete();dir.delete();}
 }
}
