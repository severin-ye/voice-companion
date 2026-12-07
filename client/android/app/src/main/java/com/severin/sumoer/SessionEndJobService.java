package com.severin.sumoer;

import android.app.job.JobParameters;
import android.app.job.JobService;

import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.*;
import org.json.JSONArray;
import org.json.JSONObject;

/** Network-constrained background HTTP job. It never opens a microphone. */
public final class SessionEndJobService extends JobService {
    private final AtomicInteger generation=new AtomicInteger();
    private volatile Call activeCall;
    private final OkHttpClient client=new OkHttpClient.Builder().callTimeout(10,TimeUnit.SECONDS).retryOnConnectionFailure(false).build();
    @Override public boolean onStartJob(JobParameters parameters) {
        if(ConnectionRuntime.suspended(this))return false;
        int current=generation.incrementAndGet();
        new Thread(()-> {
            boolean retry=false;
            try {
                JSONArray items=PendingSessionEnds.read(this);
                for(int i=0;i<items.length() && i<8 && current==generation.get();i++) {
                    JSONObject item=items.getJSONObject(i); String origin=OriginPolicy.origin(item.getString("origin")),id=item.getString("sessionId");
                    JSONObject credentials=CallCredentials.get(this,origin);
                    String cookie=credentials==null?null:credentials.optString("cookie");
                    if(cookie==null || cookie.isEmpty()) { PendingSessionEnds.publish(this,"请重新打开配对链接以同步结束标记"); retry=true; break; }
                    HttpUrl url=HttpUrl.get(origin).newBuilder().addPathSegment("api").addPathSegment("sessions").addPathSegment(id).addPathSegment("end").build();
                    JSONObject body=new JSONObject().put("reason",item.getString("reason"));
                    Request request=new Request.Builder().url(url).header("Origin",origin).header("Cookie",cookie)
                        .post(RequestBody.create(body.toString(),MediaType.get("application/json"))).build();
                    if(ConnectionRuntime.suspended(this))break;
                    AutoCloseable remoteLease=ConnectionRuntime.acquireCall(getApplicationContext(),origin);
                    try {
                        if(current!=generation.get())break;
                        OkHttpClient transport=LanTls.configure(client.newBuilder().followRedirects(false).followSslRedirects(false),origin,credentials.optString("certificateSha256")).build();
                        Call call=transport.newCall(request); activeCall=call;
                        if(current!=generation.get())call.cancel();
                        try(Response response=call.execute()) {
                            if(response.isSuccessful()) PendingSessionEnds.acknowledge(this,origin,id);
                            else { PendingSessionEnds.publish(this,response.code()==401||response.code()==403?"配对已失效，请重新配对后同步":"结束标记同步失败，稍后自动重试"); retry=true; break; }
                        } finally { if(activeCall==call) activeCall=null; transport.connectionPool().evictAll(); }
                    } finally { if(remoteLease!=null)remoteLease.close(); }
                }
                retry|=PendingSessionEnds.read(this).length()>0;
            } catch(Exception unavailable) { retry=true; PendingSessionEnds.publish(this,"当前无法同步，已保留结束标记并等待网络恢复"); }
            finally { if(current==generation.get()) jobFinished(parameters,retry); }
        },"sumoer-end-sync").start();
        return true;
    }
    @Override public boolean onStopJob(JobParameters parameters) { generation.incrementAndGet(); Call call=activeCall; if(call!=null) call.cancel(); return true; }
    @Override public void onDestroy() { generation.incrementAndGet(); Call call=activeCall; if(call!=null) call.cancel(); client.connectionPool().evictAll(); client.dispatcher().executorService().shutdown(); super.onDestroy(); }
}
