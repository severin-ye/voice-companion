package com.severin.sumoer;

import android.Manifest;
import android.bluetooth.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.os.Build;
import android.provider.Settings;
import android.util.Base64;
import java.io.*;
import java.net.*;
import java.security.SecureRandom;
import java.util.*;
import java.util.concurrent.*;
import okhttp3.*;
import org.json.*;

/** Stable loopback TCP authority, one selected transport and a microphone-free control lease. */
final class ConnectionRuntime {
    interface Sink { void state(Map<String,Object> state); }
    private static final ConnectionGate gate=new ConnectionGate();
    private static final Set<Sink> sinks=new HashSet<>();
    private static final Set<Socket> forwarded=new HashSet<>();
    private static final Set<Call> calls=new HashSet<>();
    private static final Set<AutoCloseable> pending=new HashSet<>();
    private static final ScheduledExecutorService deadlines=Executors.newSingleThreadScheduledExecutor();
    private static volatile ServerSocket listener;
    private static volatile Route route;
    private static volatile boolean selected;
    private static volatile String reason="",deviceId="",deviceKey="";
    private static volatile ConnectionPolicy policy;
    private static Context context;
    private static boolean preparing;
    private static volatile Thread recoveryWorker;
    private static volatile String bootstrapCandidate;
    private static volatile boolean silenceEnding;
    private static long authorization;
    static synchronized long authorizePrepare(){return ++authorization;}
    static synchronized long currentEpoch(){return gate.epoch();}
    static synchronized void serviceDestroyed(long epoch){if(gate.accepts(epoch)&&context!=null)stop(context,"service_destroy");}
    static final class Failure extends IOException { final String code;Failure(String code){super(code);this.code=code;} }
    private interface Route extends AutoCloseable {void forward(Socket socket) throws Exception;String name();int port();boolean alive();void close();}
    static synchronized void subscribe(Sink sink){sinks.add(sink);}
    static synchronized void unsubscribe(Sink sink){sinks.remove(sink);}
    static synchronized Map<String,Object> status(){
        Map<String,Object> m=new HashMap<>();Route r=route;
        boolean running=listener!=null&&!gate.suspended()&&!silenceEnding;
        m.put("running",running);m.put("suspended",(gate.suspended()&&ConnectionGate.stopsStandby(reason))||silenceEnding);
        m.put("waiting",running&&!selected);m.put("recovering",running&&!selected&&retryable(reason));
        m.put("selected",running&&selected);m.put("route",r==null?"":r.name());
        m.put("localPort",running?listener.getLocalPort():null);m.put("reason",reason);m.put("deviceId",deviceId);
        m.put("hasPairing",policy!=null&&!deviceId.isEmpty());
        if(policy!=null){m.put("certificateSha256",policy.pin);m.put("origin",ConnectionPolicy.ORIGIN);}
        return m;
    }
    static Map<String,Object> snapshot(Context c){
        Map<String,Object> m=status();
        android.content.SharedPreferences control=c.getSharedPreferences("connection_control",0);
        if(!Boolean.TRUE.equals(m.get("running"))){m.put("suspended",control.getBoolean("suspended",false));m.put("reason",control.getString("reason",""));}
        try {
            JSONObject saved=stored(c);
            m.put("hasPairing",saved!=null);
            if(saved!=null){ConnectionPolicy p=storedPolicy(saved);m.put("deviceId",saved.getString("deviceId"));m.put("certificateSha256",p.pin);m.put("origin",ConnectionPolicy.ORIGIN);}
            else m.put("reason","pairing_missing");
        } catch(Exception error){m.put("hasPairing",hasStored(c));m.put("reason","pairing_corrupt");m.put("recovering",false);}
        return m;
    }
    private static JSONObject stored(Context c)throws Failure {
        try{JSONObject saved=ConnectionCredentials.get(c);if(saved!=null){storedPolicy(saved);if(!validIdentity(saved.optString("deviceId"),saved.optString("deviceKey")))throw new IllegalArgumentException();}return saved;}
        catch(Exception error){throw new Failure("pairing_corrupt");}
    }
    private static ConnectionPolicy storedPolicy(JSONObject saved)throws Exception{return new ConnectionPolicy((Map<?,?>)mapValue(saved.getJSONObject("config")));}
    static boolean validIdentity(String id,String key){return id.matches("[a-f0-9-]{36}")&&key.matches("[A-Za-z0-9_-]{43}");}
    static Map<String,Object> restore(Context c,long permit)throws Exception {
        JSONObject saved=stored(c);if(saved==null)throw new Failure("pairing_missing");
        return prepare(c,storedPolicy(saved).config,permit);
    }
    static boolean storedUsesBluetooth(Context c)throws Exception {JSONObject saved=stored(c);if(saved==null)throw new Failure("pairing_missing");return storedPolicy(saved).address!=null;}
    private static void emit(){List<Sink> copy;synchronized(ConnectionRuntime.class){copy=new ArrayList<>(sinks);}Map<String,Object> m=status();for(Sink s:copy)s.state(m);}
    static Integer localPort(String origin){ServerSocket s=listener;return !gate.suspended()&&s!=null&&ConnectionPolicy.ORIGIN.equals(OriginPolicy.origin(origin))?s.getLocalPort():null;}
    static boolean suspended(Context c){return (gate.suspended()||silenceEnding)&&c.getSharedPreferences("connection_control",0).getBoolean("suspended",false);}
    static boolean hasStored(Context c){return c.getSharedPreferences("connection_credentials",0).contains("pair");}
    static synchronized void track(AutoCloseable value,long epoch) throws Exception {if(!gate.accepts(epoch)){value.close();throw new Failure("cancelled");}pending.add(value);}
    static synchronized void untrack(AutoCloseable value){pending.remove(value);}
    static Map<String,Object> prepare(Context c,Map<?,?> config,long permit) throws Exception {
        ConnectionPolicy requested=new ConnectionPolicy(config);long epoch=-1;
        // Read and validate before retiring any healthy connection. Never silently regenerate a corrupt identity.
        JSONObject saved=stored(c);ConnectionPolicy savedPolicy=saved==null?null:storedPolicy(saved);
        ConnectionPolicy next=ConnectionPolicy.authoritative(requested,savedPolicy);
        boolean same=savedPolicy!=null&&requested.pin.equalsIgnoreCase(savedPolicy.pin);
        synchronized(ConnectionRuntime.class){
            if(permit!=authorization||silenceEnding)throw new Failure("cancelled");if(preparing)throw new Failure("transport");
            if(!gate.suspended()&&listener!=null&&policy!=null){
                if(policy.pin.equals(next.pin)&&retryable(reason)){
                    policy=ConnectionPolicy.authoritative(requested,policy);
                    if(!requested.token.equals(policy.token))bootstrapCandidate=requested.token;
                    persist(gate.epoch());return attachmentStatus();
                }
                if(!policy.pin.equals(next.pin)&&route!=null&&route.alive())throw new Failure("pairing_busy");
            }
            if(CallService.isActive())throw new Failure("pairing_busy");preparing=true;
        }
        try {
            stop(c,"replace");
            synchronized(ConnectionRuntime.class){
                if(permit!=authorization||silenceEnding)throw new Failure("cancelled");
                context=c.getApplicationContext();policy=next;bootstrapCandidate=same&&!requested.token.equals(next.token)?requested.token:null;deviceId=same?saved.getString("deviceId"):"";deviceKey=same?saved.getString("deviceKey"):"";
                if(!same){deviceId=UUID.randomUUID().toString();byte[] bytes=new byte[32];new SecureRandom().nextBytes(bytes);deviceKey=Base64.encodeToString(bytes,Base64.URL_SAFE|Base64.NO_WRAP|Base64.NO_PADDING);}
                epoch=gate.resume();reason="";selected=false;
                // Identity and authoritative endpoints survive offline starts and lost enroll responses.
                persist(epoch);
                if(!c.getSharedPreferences("connection_control",0).edit().putBoolean("suspended",false).putString("reason","").commit())throw new Failure("pairing_storage");
                listener=new ServerSocket(0,32,InetAddress.getByName("127.0.0.1"));
                final long activeEpoch=epoch;
                new Thread(()->accept(activeEpoch),"sumoer-connection-tcp").start();
                // Connected-device foreground service owns the only retry loop; no microphone is started.
                c.startForegroundService(new Intent(c,ConnectionService.class));
            }
            emit();return attachmentStatus();
        } catch(Exception failed){if(epoch>=0&&gate.accepts(epoch))stop(c,"failure");throw categorize(failed);}
        finally{synchronized(ConnectionRuntime.class){preparing=false;}}
    }
    private static synchronized Map<String,Object> attachmentStatus(){Map<String,Object> result=status();if(policy!=null&&!deviceKey.isEmpty()&&!gate.suspended()&&!silenceEnding)result.put("deviceKey",deviceKey);return result;}
    static synchronized void startRecovery(long epoch){
        if(!gate.claimRecovery(epoch)||silenceEnding)return;
        recoveryWorker=new Thread(()->monitor(epoch),"sumoer-connection-control");recoveryWorker.start();
    }
    private static String name(Context c){String n=Settings.Global.getString(c.getContentResolver(),"device_name");if(n==null||n.trim().isEmpty())n=Build.MODEL;return n==null?"Android":n.substring(0,Math.min(n.length(),80));}
    private static synchronized void persist(long epoch) throws Exception {if(!gate.accepts(epoch)||silenceEnding)throw new Failure("cancelled");ConnectionCredentials.put(context,new JSONObject().put("config",new JSONObject(policy.config)).put("deviceId",deviceId).put("deviceKey",deviceKey));}
    private static Route choose(long epoch) throws Exception {
        if(silenceEnding)throw new Failure("cancelled");
        Exception last=new Failure("transport");ConnectionPolicy p=policy;
        if(p.address!=null)try {Route r=bluetooth(p.address,epoch);return verify(r,epoch);}catch(Exception e){if(!retryable(categorize(e).code))throw e;last=e;}
        for(URI endpoint:p.lan)try {if(!gate.accepts(epoch))throw new Failure("cancelled");Route r=new TcpRoute(endpoint.getHost(),endpoint.getPort(),"lan",null);return verify(r,epoch);}catch(Exception e){if(!retryable(categorize(e).code))throw e;last=e;}
        if(p.remote!=null)try {if(!gate.accepts(epoch))throw new Failure("cancelled");EasyTierRuntime.Lease lease=EasyTierRuntime.acquire(context,p.remote);Route r=new TcpRoute("127.0.0.1",lease.localPort,"public",lease);return verify(r,epoch);}catch(Exception e){if(!retryable(categorize(e).code))throw e;last=e;}
        throw categorize(last);
    }
    private static Route verify(Route r,long epoch) throws Exception {
        try {
            if(!gate.accepts(epoch)||silenceEnding)throw new Failure("cancelled");
            try{request(r,"/api/connection",policy.token,null,false,epoch);}
            catch(Exception denied){
                String candidate=bootstrapCandidate;
                if(!"unauthorized".equals(categorize(denied).code)||candidate==null)throw denied;
                // An explicit replacement bootstrap is accepted only by the same pinned computer.
                // Never apply this fallback to the device link or replay any conversation write.
                request(r,"/api/connection",candidate,null,false,epoch);
                synchronized(ConnectionRuntime.class){
                    if(!gate.accepts(epoch)||silenceEnding)throw new Failure("cancelled");
                    policy=policy.verifiedBootstrap(candidate,true);persist(epoch);
                    if(candidate.equals(bootstrapCandidate))bootstrapCandidate=null;
                }
            }
            if(!gate.accepts(epoch)||silenceEnding)throw new Failure("cancelled");return r;
        }catch(Exception e){r.close();throw e;}
    }
    private static Route bluetooth(String address,long epoch) throws Exception {
        if(Build.VERSION.SDK_INT>=31&&context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)!=PackageManager.PERMISSION_GRANTED)throw new Failure("bluetooth_permission");
        BluetoothManager manager=context.getSystemService(BluetoothManager.class);BluetoothAdapter adapter=manager==null?null:manager.getAdapter();
        if(adapter==null||!adapter.isEnabled())throw new Failure("bluetooth_unavailable");
        BluetoothDevice device=adapter.getRemoteDevice(address);if(device.getBondState()!=BluetoothDevice.BOND_BONDED)throw new Failure("bluetooth_unavailable");
        BluetoothSocket socket=device.createRfcommSocketToServiceRecord(UUID.fromString(ConnectionPolicy.UUID));track(socket,epoch);
        ScheduledFuture<?> timeout=deadlines.schedule(()->{try{socket.close();}catch(IOException ignored){}},3500,TimeUnit.MILLISECONDS);
        try {socket.connect();BluetoothMux mux=new BluetoothMux(socket.getInputStream(),socket.getOutputStream(),socket);return new Route(){public void forward(Socket s)throws Exception{mux.open(s);}public String name(){return "bluetooth";}public int port(){return 0;}public boolean alive(){return mux.alive();}public void close(){mux.close();}};}
        catch(Exception e){socket.close();throw e;}finally{timeout.cancel(false);untrack(socket);}
    }
    private static final class TcpRoute implements Route {
        final String host,label;final int port;final EasyTierRuntime.Lease lease;volatile boolean closed;
        TcpRoute(String h,int p,String n,EasyTierRuntime.Lease l){host=h;port=p;label=n;lease=l;}
        public int port(){return port;}public String name(){return label;}public boolean alive(){return !closed&&(lease==null||Boolean.TRUE.equals(EasyTierRuntime.status().get("running")));}public void close(){closed=true;if(lease!=null)lease.close();}
        public void forward(Socket s)throws Exception{Socket target=new Socket();synchronized(ConnectionRuntime.class){if(closed||gate.suspended()){target.close();throw new Failure("cancelled");}forwarded.add(target);}try{target.connect(new InetSocketAddress(host,port),3000);if(closed||gate.suspended())throw new Failure("cancelled");pump(s,target);pump(target,s);}catch(Exception e){drop(s);drop(target);throw e;}}
    }
    private static void pump(Socket a,Socket b){new Thread(()->{try{byte[] buffer=new byte[16384];int n;InputStream in=a.getInputStream();OutputStream out=b.getOutputStream();while((n=in.read(buffer))!=-1){out.write(buffer,0,n);out.flush();}}catch(IOException ignored){}finally{drop(a);drop(b);}},"sumoer-route-stream").start();}
    private static void drop(Socket s){synchronized(ConnectionRuntime.class){forwarded.remove(s);}try{s.close();}catch(IOException ignored){}}
    private static void accept(long epoch){try{ServerSocket server=listener;while(gate.accepts(epoch)){Socket s=server.accept();synchronized(ConnectionRuntime.class){forwarded.removeIf(Socket::isClosed);if(!gate.accepts(epoch)||forwarded.size()>=64){s.close();continue;}forwarded.add(s);}Route r=route;try{if(r==null)throw new IOException();r.forward(s);}catch(Exception e){drop(s);}}}catch(IOException ignored){}}
    private static JSONObject request(Route r,String path,String key,JSONObject body,boolean poll,long epoch)throws Exception {
        // Probe each candidate through a temporary local socket, retaining logical authority and pin.
        try(ServerSocket local=new ServerSocket(0,1,InetAddress.getByName("127.0.0.1"))) {
            track(local,epoch);new Thread(()->{try{Socket s=local.accept();synchronized(ConnectionRuntime.class){if(!gate.accepts(epoch)){s.close();return;}forwarded.add(s);}r.forward(s);}catch(Exception ignored){}},"sumoer-control-tcp").start();
            OkHttpClient client=LanTls.configureLocal(new OkHttpClient.Builder().connectTimeout(3500,TimeUnit.MILLISECONDS).readTimeout(poll?30:5,TimeUnit.SECONDS).callTimeout(poll?32:7,TimeUnit.SECONDS).retryOnConnectionFailure(false),ConnectionPolicy.ORIGIN,policy.pin,local.getLocalPort()).build();
            Request.Builder b=new Request.Builder().url(ConnectionPolicy.ORIGIN+path).header("Origin",ConnectionPolicy.ORIGIN).header("X-Sumoer-Access",key).header("X-Sumoer-Device",deviceId).header("X-Sumoer-Route",r.name());
            if(body!=null)b.post(RequestBody.create(body.toString(),MediaType.get("application/json")));
            Call call=client.newCall(b.build());synchronized(ConnectionRuntime.class){if(!gate.accepts(epoch))throw new Failure("cancelled");calls.add(call);}
            try(Response response=call.execute()){if(response.code()==401||response.code()==403)throw new Failure("unauthorized");if(!response.isSuccessful()||response.body()==null)throw new Failure("transport");if(response.body().contentLength()>65536)throw new Failure("transport");try(Reader reader=response.body().charStream()){StringBuilder text=new StringBuilder();char[] chars=new char[2048];int n;while((n=reader.read(chars))!=-1){if(text.length()+n>65536)throw new Failure("transport");text.append(chars,0,n);}return new JSONObject(text.toString());}}
            finally{synchronized(ConnectionRuntime.class){calls.remove(call);}client.connectionPool().evictAll();client.dispatcher().executorService().shutdown();untrack(local);}
        }
    }
    private static void monitor(long epoch){int failures=0;long generation=-1;while(gate.accepts(epoch)&&!silenceEnding){Route r=route;try{
        if(r==null){
            Route candidate=choose(epoch);
            try{
                JSONObject enrollment=request(candidate,"/api/device/enroll",policy.token,new JSONObject().put("id",deviceId).put("name",name(context)).put("key",deviceKey),false,epoch);
                if(!deviceId.equals(enrollment.optString("deviceId")))throw new Failure("unauthorized");
                synchronized(ConnectionRuntime.class){
                    if(!gate.accepts(epoch)||silenceEnding)throw new Failure("cancelled");
                    CallCredentials.put(context,ConnectionPolicy.ORIGIN,"sumoer_access_8443="+deviceKey,policy.pin);
                    route=candidate;selected=enrollment.optBoolean("selected");reason="";
                }
                r=candidate;generation=-1;failures=0;emit();if(selected)PendingSessionEnds.schedule(context);
            }catch(Exception error){candidate.close();throw error;}
        }
        JSONObject result=request(r,"/api/device/link?generation="+generation+"&timeout=25000",deviceKey,null,true,epoch);boolean next=result.optBoolean("selected");generation=result.optLong("generation",generation);
        boolean acquiredSelection;
        synchronized(ConnectionRuntime.class){if(!gate.accepts(epoch)||silenceEnding)return;boolean preempt=selected&&!next;acquiredSelection=!selected&&next;selected=next;reason="";if(preempt)CallService.preempt();}
        if(acquiredSelection)PendingSessionEnds.schedule(context);
        JSONObject endpoints=result.optJSONObject("endpoints");if(endpoints!=null){Map<String,Object> updated=new HashMap<>(policy.config);if(endpoints.has("lanOrigins"))updated.put("lanOrigins",mapValue(endpoints.get("lanOrigins")));if(endpoints.has("remote"))updated.put("remote",mapValue(endpoints.get("remote")));ConnectionPolicy validated=new ConnectionPolicy(updated);synchronized(ConnectionRuntime.class){if(!gate.accepts(epoch))return;policy=validated;}persist(epoch);}failures=0;emit();
        // A server may respond immediately; bound successful polling without busy spinning.
        Thread.sleep(1000);
    }catch(Exception failed){
        if(!gate.accepts(epoch)||silenceEnding)return;
        failures=Math.min(failures+1,30);
        Failure classified=categorize(failed);
        if(!retryable(classified.code)){
            // A rejected device lease cannot be repaired by switching transports.
            synchronized(ConnectionRuntime.class){if(!gate.accepts(epoch)||silenceEnding)return;reason=classified.code;if(selected){selected=false;CallService.preempt();}}
            stop(context,classified.code);return;
        }else if(r==null){
            synchronized(ConnectionRuntime.class){if(!gate.accepts(epoch)||silenceEnding)return;reason=classified.code;selected=false;}emit();
        }else if(failures>=2){
            try{
                boolean verified=false;
                if(r!=null&&r.alive()){
                    try{request(r,"/api/connection",policy.token,null,false,epoch);verified=true;}
                    catch(Exception probe){if(!retryable(categorize(probe).code))throw probe;}
                }
                // Control HTTP/JSON/metadata failures alone do not invalidate voice.
                if(shouldReplaceRoute(verified,false,false)){
                    Route replacement=choose(epoch);
                    synchronized(ConnectionRuntime.class){
                        if(!gate.accepts(epoch)||silenceEnding){replacement.close();return;}
                        if(shouldReplaceRoute(false,sameEndpoint(r,replacement),false)){
                            route=replacement;
                            // Publish the verified replacement before retiring old streams.
                            closeForwarded();
                            if(r!=null)r.close();
                        }else replacement.close();
                    }
                    generation=-1;
                }
                emit();
            }catch(Exception unavailable){
                if(!retryable(categorize(unavailable).code)){
                    synchronized(ConnectionRuntime.class){if(!gate.accepts(epoch)||silenceEnding)return;reason=categorize(unavailable).code;if(selected){selected=false;CallService.preempt();}}
                    stop(context,categorize(unavailable).code);return;
                }else {synchronized(ConnectionRuntime.class){if(!gate.accepts(epoch)||silenceEnding)return;reason=categorize(unavailable).code;selected=false;}emit();}
            }
        }
        try{Thread.sleep(recoveryDelay(failures));}catch(InterruptedException e){Thread.currentThread().interrupt();return;}
    }}}
    static boolean retryable(String code){return "".equals(code)||"transport".equals(code)||"timeout".equals(code)||"bluetooth_unavailable".equals(code);}
    static boolean shouldReplaceRoute(boolean existingVerified,boolean sameVerifiedEndpoint,boolean unauthorized){return !unauthorized&&!existingVerified&&!sameVerifiedEndpoint;}
    static long recoveryDelay(int failures){return Math.min(30000L,1000L<<(Math.min(6,Math.max(0,failures-1))));}
    private static boolean sameEndpoint(Route a,Route b){
        if(!(a instanceof TcpRoute)||!(b instanceof TcpRoute)||!a.alive())return false;
        TcpRoute first=(TcpRoute)a,second=(TcpRoute)b;
        return first.host.equals(second.host)&&first.port==second.port&&first.label.equals(second.label);
    }
    static void finishSilence(Context c,String origin,String id,String cookie,String pin){
        final int port;final long finishEpoch;
        synchronized(ConnectionRuntime.class){
            if(silenceEnding)return;silenceEnding=true;authorization++;reason="silence";selected=false;
            c.getSharedPreferences("connection_control",0).edit().putBoolean("suspended",true).putString("reason","silence").commit();
            c.getSystemService(android.app.job.JobScheduler.class).cancel(PendingSessionEnds.JOB_ID);
            for(Call call:calls)call.cancel();calls.clear();
            port=listener!=null&&!gate.suspended()?listener.getLocalPort():0;
            finishEpoch=gate.epoch();
        }
        // This deadline owns shutdown independently of network callbacks and Activity/Dart lifetime.
        deadlines.schedule(()->endSilence(c,finishEpoch),1500,TimeUnit.MILLISECONDS);emit();
        if(port==0){endSilence(c,finishEpoch);return;}
        new Thread(()->{
            OkHttpClient client=null;Call call=null;
            try{
                client=LanTls.configureLocal(new OkHttpClient.Builder().connectTimeout(700,TimeUnit.MILLISECONDS).readTimeout(1200,TimeUnit.MILLISECONDS).callTimeout(1400,TimeUnit.MILLISECONDS).retryOnConnectionFailure(false),origin,pin,port).build();
                HttpUrl url=HttpUrl.get(origin).newBuilder().addPathSegment("api").addPathSegment("sessions").addPathSegment(id).addPathSegment("end").build();
                Request.Builder request=new Request.Builder().url(url).header("Origin",origin).header("Cookie",cookie).post(RequestBody.create("{\"reason\":\"silence\"}",MediaType.get("application/json")));
                if(!deviceKey.isEmpty())request.header("X-Sumoer-Access",deviceKey);
                call=client.newCall(request.build());synchronized(ConnectionRuntime.class){if(gate.suspended()||!silenceEnding||gate.epoch()!=finishEpoch)return;calls.add(call);}
                try(Response response=call.execute()){if(response.isSuccessful())PendingSessionEnds.acknowledge(c,origin,id);}
            }catch(Exception deferred){/* Durable queue is retried on the next explicit foreground connection. */}
            finally{if(call!=null)synchronized(ConnectionRuntime.class){calls.remove(call);}if(client!=null){client.connectionPool().evictAll();client.dispatcher().executorService().shutdown();}endSilence(c,finishEpoch);}
        },"sumoer-final-silence-receipt").start();
    }
    private static synchronized void endSilence(Context c,long epoch){if(silenceEnding&&gate.epoch()==epoch)stop(c,"silence");}
    private static synchronized void closeForwarded(){for(Socket s:new ArrayList<>(forwarded))drop(s);}
    static void stop(Context c,String why){Route old;ServerSocket server;List<AutoCloseable> closing;synchronized(ConnectionRuntime.class){if(!"replace".equals(why))authorization++;gate.stop();Thread worker=recoveryWorker;recoveryWorker=null;if(worker!=null)worker.interrupt();silenceEnding=false;bootstrapCandidate=null;reason=why;selected=false;old=route;route=null;server=listener;listener=null;closing=new ArrayList<>(pending);pending.clear();for(Call call:calls)call.cancel();calls.clear();closeForwarded();
        if(ConnectionGate.stopsStandby(why)){c.getSharedPreferences("connection_control",0).edit().putBoolean("suspended",true).putString("reason",why).commit();android.app.job.JobScheduler jobs=c.getSystemService(android.app.job.JobScheduler.class);jobs.cancel(PendingSessionEnds.JOB_ID);EasyTierRuntime.stopAll();}
        if(!"replace".equals(why)){c.getSharedPreferences("connection_control",0).edit().putString("reason",why).commit();c.stopService(new Intent(c,ConnectionService.class));}
        }
        if(server!=null)try{server.close();}catch(IOException ignored){}for(AutoCloseable value:closing)try{value.close();}catch(Exception ignored){}if(old!=null)old.close();emit();
    }
    static Failure categorize(Exception e){
        if(e instanceof Failure)return (Failure)e;
        Throwable cause=e;
        for(int depth=0;cause!=null&&depth<32;depth++,cause=cause.getCause())
            if(cause instanceof java.security.cert.CertificateException||cause instanceof javax.net.ssl.SSLPeerUnverifiedException)return new Failure("tls");
        if(e instanceof javax.net.ssl.SSLProtocolException)return new Failure("tls");
        if(e instanceof SocketTimeoutException||e instanceof TimeoutException)return new Failure("timeout");
        if(e instanceof SecurityException)return new Failure("bluetooth_permission");
        return new Failure("transport");
    }
    private static Object mapValue(Object value)throws JSONException{if(value==JSONObject.NULL)return null;if(value instanceof JSONArray){List<Object> list=new ArrayList<>();JSONArray a=(JSONArray)value;for(int i=0;i<a.length();i++)list.add(mapValue(a.get(i)));return list;}if(value instanceof JSONObject){Map<String,Object> map=new HashMap<>();JSONObject o=(JSONObject)value;Iterator<String> keys=o.keys();while(keys.hasNext()){String key=keys.next();map.put(key,mapValue(o.get(key)));}return map;}return value;}
    static AutoCloseable acquireCall(Context c,String origin)throws Exception {if(!ConnectionPolicy.ORIGIN.equals(OriginPolicy.origin(origin))||!hasStored(c))return EasyTierRuntime.acquireStored(c,origin);if(gate.suspended()||localPort(origin)==null||!selected)throw new Failure("unauthorized");return ()->{};}
}
