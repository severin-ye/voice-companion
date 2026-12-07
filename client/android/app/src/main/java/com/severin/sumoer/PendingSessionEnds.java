package com.severin.sumoer;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;

/** Durable end markers contain routing and IDs only, never a credential. */
final class PendingSessionEnds {
    static final int JOB_ID=702318;
    private static SharedPreferences prefs(Context context) { return context.getSharedPreferences("pending-session-ends",Context.MODE_PRIVATE); }
    static synchronized JSONArray read(Context context) {
        try { return new JSONArray(prefs(context).getString("items","[]")); }
        catch (Exception invalid) { throw new IllegalStateException("通话结束标记无法读取，已保留原记录"); }
    }
    static synchronized void enqueue(Context context,String origin,String id,String reason) {
        JSONArray items=read(context);
        for(int i=0;i<items.length();i++) {
            JSONObject item=items.optJSONObject(i);
            if(item!=null && origin.equals(item.optString("origin")) && id.equals(item.optString("sessionId"))) { if(!"silence".equals(reason))schedule(context); return; }
        }
        try { items.put(new JSONObject().put("origin",OriginPolicy.origin(origin)).put("sessionId",id).put("reason",reason)); }
        catch(Exception invalid) { throw new IllegalArgumentException("通话结束标记无效"); }
        if(!prefs(context).edit().putString("items",items.toString()).commit()) throw new IllegalStateException("通话结束标记未保存，请保留应用后重试");
        publish(context,""); if(!"silence".equals(reason))schedule(context);
    }
    static synchronized void acknowledge(Context context,String origin,String id) {
        JSONArray next=new JSONArray(),items=read(context);
        for(int i=0;i<items.length();i++) { JSONObject item=items.optJSONObject(i); if(item!=null && !(origin.equals(item.optString("origin")) && id.equals(item.optString("sessionId")))) next.put(item); }
        if(!prefs(context).edit().putString("items",next.toString()).commit()) throw new IllegalStateException("通话同步回执未保存");
        publish(context,"");
    }
    static void schedule(Context context) {
        if(ConnectionRuntime.suspended(context))return;
        if(read(context).length()==0) return;
        JobInfo job=new JobInfo.Builder(JOB_ID,new ComponentName(context,SessionEndJobService.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true)
            .setBackoffCriteria(30000,JobInfo.BACKOFF_POLICY_EXPONENTIAL).build();
        JobScheduler scheduler=context.getSystemService(JobScheduler.class);
        if(scheduler.getPendingJob(JOB_ID)!=null) return;
        if(scheduler.schedule(job)!=JobScheduler.RESULT_SUCCESS) publish(context,"等待下次打开应用后重试同步");
    }
    static void publish(Context context,String error) { CallService.notifyEndSync(read(context).length(),error); }
    static String status(Context context) { try { int count=read(context).length(); return count==0?"":"有 "+count+" 次通话结束标记待同步；联网后自动整理记忆"; } catch(RuntimeException invalid) { return invalid.getMessage(); } }
}
