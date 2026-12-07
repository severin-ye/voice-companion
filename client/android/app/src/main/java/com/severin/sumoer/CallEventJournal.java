package com.severin.sumoer;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.*;
/** Bounded JSONL sink. Only whitelisted metadata may be relayed to the paired PC. */
public final class CallEventJournal {
 private static final Set<String> KEYS=new HashSet<>(Arrays.asList("timestamp","monotonic","pid","event","call","code","focus","transport","available","wsCode","httpStatus","exception","inferenceMs","lagMs","attempt","exitReason","exitTimestamp","deviceType","messageType","incomingBytes","bufferedBytes","chunkCount","writtenFrames","playbackFrames","paused","focusSuspended","closed"));
 private static final Set<String> GAP_KEYS=new HashSet<>(Arrays.asList(
  "responseId","gapStartedMonotonic","durationMs","previousSequence","sequence","previousSegmentSequence","segmentSequence","previousChunkMs","clientReceiveAfterGapMs","clientReceiveGapMs","serverReadyGapMs","serverSendGapMs","senderWaitMs","serverSynthesisWaitMs"));
 private final File dir;private final long limit;
 public CallEventJournal(File dir,long limit){this.dir=dir;this.limit=limit;}
 public static String encode(Map<String,Object> fields){
  StringBuilder out=new StringBuilder("{");
  boolean gap="playback_gap".equals(fields.get("event"));
  for(Map.Entry<String,Object> item:fields.entrySet()){
   if(!KEYS.contains(item.getKey()) && !(gap && GAP_KEYS.contains(item.getKey())))continue;Object v=item.getValue();String value;
   if(item.getKey().equals("messageType") && !Arrays.asList("unknown","audio","status","response_end","interrupted","interruption_result","error","transcript").contains(v))v="unknown";
   if(v instanceof Boolean)value=v.toString();else if(v instanceof Number && Double.isFinite(((Number)v).doubleValue()))value=v.toString();
   else if(v instanceof String && ((String)v).matches("[A-Za-z0-9_.$-]{1,80}"))value="\""+v+"\"";else continue;
   if(out.length()>1)out.append(',');out.append('"').append(item.getKey()).append("\":").append(value);
  }return out.append("}\n").toString();
 }
 public synchronized void append(Map<String,Object> fields){try{
  byte[] bytes=encode(fields).getBytes(StandardCharsets.UTF_8);if(bytes.length>limit)return;
  if(!dir.isDirectory()&&!dir.mkdirs())return;File file=new File(dir,"call-events.jsonl"),old=new File(dir,"call-events.1.jsonl");
  if(file.length()+bytes.length>limit)Files.move(file.toPath(),old.toPath(),StandardCopyOption.REPLACE_EXISTING);
  try(FileOutputStream stream=new FileOutputStream(file,true)){stream.write(bytes);}
 }catch(Exception ignored){/* Diagnostics never control the call. */}}
 public synchronized List<String> recent(int count){
  int cap=Math.min(48,Math.max(0,count));if(cap==0)return Collections.emptyList();
  ArrayDeque<String> lines=new ArrayDeque<>();
  for(String name:new String[]{"call-events.1.jsonl","call-events.jsonl"})try{
   File file=new File(dir,name);if(!file.isFile()||file.length()>limit)continue;
   for(String line:Files.readAllLines(file.toPath(),StandardCharsets.UTF_8)){
    if(line.length()>2048||!line.startsWith("{")||!line.endsWith("}"))continue;
    lines.addLast(line);if(lines.size()>cap)lines.removeFirst();
   }
  }catch(Exception ignored){}
  return new ArrayList<>(lines);
 }
 public void mirror(File target){try{
  if(target==null||(!target.isDirectory()&&!target.mkdirs()))return;
  for(String name:new String[]{"call-events.jsonl","call-events.1.jsonl"}){File source=new File(dir,name);if(source.isFile()&&source.length()<=limit)Files.copy(source.toPath(),new File(target,name).toPath(),StandardCopyOption.REPLACE_EXISTING);}
 }catch(Exception ignored){}}
}
