package com.severin.sumoer.voice;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import org.json.*;

/** Protocol-specific durable outbox, receive cursor, cancellation and hardware progress. */
final class VoiceRecovery {
 final RecoveryJournal journal;
 VoiceRecovery(File directory,JSONObject config,int capacityMiB) {
  try {
   String identity=config.optString("origin")+"|"+config.optString("dataIdentity")+"|"+config.optString("recoveryScope")+"|"+config.optString("sessionId");
   StringBuilder name=new StringBuilder();for(byte b:MessageDigest.getInstance("SHA-256").digest(identity.getBytes(StandardCharsets.UTF_8)))name.append(String.format("%02x",b));
   journal=new RecoveryJournal(new File(directory,name+".bin"),capacityMiB*1024L*1024L);
   RecoveryJournal active=new RecoveryJournal(new File(directory,"active.bin"),8192);
   active.put("metadata",new JSONObject().put("origin",config.optString("origin")).put("dataIdentity",config.optString("dataIdentity")).put("recoveryScope",config.optString("recoveryScope")).put("sessionId",config.optString("sessionId")).put("journal",name+".bin").toString());
  }catch(Exception e){throw new IllegalStateException("语音恢复记录无法打开，原文件已保留",e);}
 }
 static JSONObject pending(File directory){
  try{
   File activeFile=new File(directory,"active.bin");if(!activeFile.exists())return new JSONObject();
   String text=new RecoveryJournal(activeFile,8192).get("metadata");if(text==null)return new JSONObject();JSONObject meta=new JSONObject(text);
   RecoveryJournal j=new RecoveryJournal(new File(directory,meta.getString("journal")),128L*1024*1024);
   return "true".equals(j.get("ended"))?new JSONObject():new JSONObject().put("pendingRecoverySessionId",meta.getString("sessionId")).put("pendingRecoveryMetadata",meta);
  }catch(Exception e){throw new IllegalStateException("语音恢复记录读取失败，原文件已保留",e);}
 }
 JSONObject stage(JSONObject source){try{
  JSONObject m=new JSONObject(source.toString());String id=journal.nextId();m.put("deliveryId",id);
  // Coalesce cumulative progress; an old ack only removes its exact ID.
  if(m.optString("type").equals("playback_progress"))for(Map.Entry<String,String> e:journal.entries("out/").entrySet()){
   JSONObject old=new JSONObject(e.getValue());if(old.optString("type").equals("playback_progress") && old.optString("responseId").equals(m.optString("responseId")) && old.optInt("sequence")==m.optInt("sequence"))journal.put(e.getKey(),null);
  }
  Map<String,String> changes=new LinkedHashMap<>();changes.put("out/"+id,m.toString());
  if(m.optString("type").equals("greeting"))changes.put("greeted","true");
  if(m.optString("type").equals("utterance"))changes.put("capture",m.toString());
  if(m.optString("type").equals("utterance_finalize") && journal.get("capture")!=null && new JSONObject(journal.get("capture")).optString("utteranceId").equals(m.optString("utteranceId")))changes.put("capture",null);
  journal.putAll(changes);return m;
 }catch(JSONException e){throw new IllegalStateException(e);}}
 boolean greeted(){return "true".equals(journal.get("greeted"));}
 JSONObject interruptedCapture(){try{String text=journal.get("capture");if(text==null)return null;JSONObject m=new JSONObject(text);m.remove("audio");m.remove("deliveryId");m.remove("append");m.remove("finalize");int count=m.optInt("chunkIndex")+1;m.remove("chunkIndex");m.put("type","utterance_finalize");m.put("chunkCount",count);return m;}catch(JSONException e){throw new IllegalStateException(e);}}
 void ack(String id){journal.put("out/"+id,null);}
 long after(){String n=journal.get("after");return n==null?0:Long.parseLong(n);}
 boolean receive(JSONObject event){long id=event.optLong("eventId",0);if(id==0)return true;
  boolean replayAudio=event.optString("type").equals("audio") && event.optBoolean("replayed");
  String audioKey="audio/"+event.optString("responseId")+"/"+event.optInt("sequence",-1);
  if(id<=after() && (!replayAudio || journal.get(audioKey)!=null))return false;
  Map<String,String> changes=new LinkedHashMap<>();changes.put("after",Long.toString(Math.max(id,after())));
  if((event.optString("type").equals("audio") || event.optString("type").equals("response_end")) && !cancelled(event.optString("responseId")) && !completed(event.optString("responseId"))){changes.put("event/"+id,event.toString());if(event.optString("type").equals("audio"))changes.put(audioKey,"true");}
  journal.putAll(changes);return true;
 }
 List<JSONObject> cached(){List<JSONObject> result=new ArrayList<>();for(String text:journal.entries("event/").values())try{JSONObject e=new JSONObject(text);if(!cancelled(e.optString("responseId")))result.add(e);}catch(JSONException e){throw new IllegalStateException(e);}return result;}
 boolean cancelled(String id){return journal.get("cancel/"+id)!=null;}
 JSONArray cancellations(){JSONArray a=new JSONArray();for(String k:journal.entries("cancel/").keySet())a.put(k.substring(7));return a;}
 void cancel(String id){journal.put("cancel/"+id,"true");dropEvents(id);}
 boolean completed(String id){return journal.get("completed/"+id)!=null;}
 JSONObject complete(String id){try{
  String deliveryId=journal.nextId();JSONObject delivery=new JSONObject().put("type","playback_complete").put("responseId",id).put("deliveryId",deliveryId);
  Map<String,String> changes=new LinkedHashMap<>();changes.put("completed/"+id,"true");changes.put("out/"+deliveryId,delivery.toString());
  for(Map.Entry<String,String> e:journal.entries("event/").entrySet())if(new JSONObject(e.getValue()).optString("responseId").equals(id))changes.put(e.getKey(),null);
  journal.putAll(changes);return delivery;
 }catch(JSONException e){throw new IllegalStateException(e);}}
 void dropEvents(String id){Map<String,String> changes=new LinkedHashMap<>();for(Map.Entry<String,String> e:journal.entries("event/").entrySet())try{if(new JSONObject(e.getValue()).optString("responseId").equals(id))changes.put(e.getKey(),null);}catch(JSONException error){throw new IllegalStateException(error);}journal.putAll(changes);}
 JSONObject playback(){try{String p=journal.get("playback");return p==null?new JSONObject():new JSONObject(p);}catch(JSONException e){throw new IllegalStateException(e);}}
 void progress(String response,int sequence,int bytes){try{JSONObject old=playback();if(!response.equals(old.optString("responseId")) || sequence>old.optInt("sequence",-1) || sequence==old.optInt("sequence",-1) && bytes>old.optInt("playedBytes"))journal.put("playback",new JSONObject().put("responseId",response).put("sequence",sequence).put("playedBytes",bytes).toString());}catch(JSONException e){throw new IllegalStateException(e);}}
 void end(){
  journal.put("ended","true");
  List<String> remove=new ArrayList<>(journal.entries("event/").keySet());
  for(Map.Entry<String,String> e:journal.entries("out/").entrySet())try{String type=new JSONObject(e.getValue()).optString("type");if(!type.equals("utterance") && !type.equals("utterance_finalize"))remove.add(e.getKey());}catch(JSONException error){throw new IllegalStateException(error);}
  journal.removeKeys(remove);
 }
}
