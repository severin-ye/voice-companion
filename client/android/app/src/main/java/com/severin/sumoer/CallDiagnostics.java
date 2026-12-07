package com.severin.sumoer;
import android.app.*;
import android.content.Context;
import android.os.*;
import java.io.File;
import java.util.*;
import java.util.concurrent.*;
/** Bounded asynchronous diagnostic queue, app-private canonical log and USB-readable mirror. */
public final class CallDiagnostics {
 private static final ThreadPoolExecutor worker=new ThreadPoolExecutor(1,1,30,TimeUnit.SECONDS,new ArrayBlockingQueue<>(128),r->new Thread(r,"sumoer-diagnostics"),new ThreadPoolExecutor.DiscardPolicy());
 private static volatile Context app;private static volatile CallEventJournal journal;private static boolean exitsRead;
 public static synchronized void init(Context context){
  app=context.getApplicationContext();if(journal==null)journal=new CallEventJournal(new File(app.getFilesDir(),"diagnostics"),256*1024);
  if(!exitsRead){exitsRead=true;submit(()->{
   if(Build.VERSION.SDK_INT>=30)try{
    ActivityManager manager=(ActivityManager)app.getSystemService(Context.ACTIVITY_SERVICE);
    for(ApplicationExitInfo info:manager.getHistoricalProcessExitReasons(null,0,4))event("process_exit","exitReason",info.getReason(),"exitTimestamp",info.getTimestamp());
   }catch(RuntimeException ignored){}export();
  });}
 }
 public static void event(String name,Object... fields){
  if(journal==null)return;Map<String,Object> values=new LinkedHashMap<>();values.put("timestamp",System.currentTimeMillis());values.put("monotonic",SystemClock.elapsedRealtime());values.put("pid",android.os.Process.myPid());values.put("event",name);
  for(int i=0;i+1<fields.length;i+=2)if(fields[i] instanceof String)values.put((String)fields[i],fields[i+1]);record(values);
 }
 public static void record(Map<String,Object> values){if(journal!=null)submit(()->journal.append(values));}
 public static void export(){submit(()->{try{journal.mirror(app.getExternalFilesDir("diagnostics"));}catch(RuntimeException ignored){}});}
 public static List<String> recent(){try{return journal==null?Collections.emptyList():journal.recent(48);}catch(RuntimeException ignored){return Collections.emptyList();}}
 private static void submit(Runnable action){try{worker.execute(()->{try{action.run();}catch(RuntimeException ignored){}});}catch(RuntimeException ignored){}}
}
