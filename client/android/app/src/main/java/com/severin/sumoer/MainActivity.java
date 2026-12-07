package com.severin.sumoer;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.*;
import android.view.MotionEvent;
import io.flutter.embedding.android.FlutterActivity;
import io.flutter.embedding.engine.FlutterEngine;
import io.flutter.plugin.common.MethodCall;
import io.flutter.plugin.common.MethodChannel;
import com.severin.sumoer.voice.VoiceCues;
import java.util.*;
import org.json.*;

/** Flutter controls the call; only CallService owns microphone/background audio. */
public final class MainActivity extends FlutterActivity implements CallService.Sink, ConnectionRuntime.Sink {
    private final Handler main = new Handler(Looper.getMainLooper());
    private MethodChannel channel;
    private MethodChannel credentials;
    private MethodChannel remote;
    private MethodChannel connection;
    private Map<?,?> pendingConnection;
    private boolean pendingRestore;
    private MethodChannel.Result pendingConnectionResult;
    private EasyTierRuntime.Lease remoteLease;
    private final java.util.concurrent.atomic.AtomicInteger remoteGeneration=new java.util.concurrent.atomic.AtomicInteger();
    private boolean destroyed;
    private boolean resumed;
    private boolean startSubmitted;
    private long lastTouch = -15001;
    private JSONObject pendingConfig;
    private MethodChannel.Result pendingResult;
    private VoiceCues preview;
    @Override protected void onCreate(Bundle saved){super.onCreate(saved);CallDiagnostics.init(this);CallDiagnostics.event("activity_create");}
    @Override public void configureFlutterEngine(FlutterEngine engine) {
        super.configureFlutterEngine(engine);
        channel = new MethodChannel(engine.getDartExecutor().getBinaryMessenger(), "sumoer/call");
        channel.setMethodCallHandler(this::command);
        CallService.subscribe(this);
        connection=new MethodChannel(engine.getDartExecutor().getBinaryMessenger(),"sumoer/connection");
        ConnectionRuntime.subscribe(this);
        connection.setMethodCallHandler((call,result)->{
            if("status".equals(call.method)){result.success(ConnectionRuntime.status());return;}
            if("snapshot".equals(call.method)){result.success(ConnectionRuntime.snapshot(this));return;}
            if("release".equals(call.method)){result.success(null);return;}
            if("stop".equals(call.method)){remoteGeneration.incrementAndGet();if(remoteLease!=null){remoteLease.close();remoteLease=null;}ConnectionRuntime.stop(this,"silence".equals(call.argument("reason"))?"silence":"stop");result.success(null);return;}
            if(!"prepare".equals(call.method)&&!"restore".equals(call.method)){result.notImplemented();return;}
            if(!resumed||!hasWindowFocus()){result.error("cancelled","请在前台恢复连接",null);return;}
            if(pendingConnectionResult!=null){result.error("transport","连接请求进行中",null);return;}
            Object input=call.arguments;if(input instanceof Map && ((Map<?,?>)input).containsKey("config"))input=((Map<?,?>)input).get("config");
            try{pendingRestore="restore".equals(call.method);boolean bluetooth;
                if(pendingRestore){bluetooth=ConnectionRuntime.storedUsesBluetooth(this);pendingConnection=null;}else{if(!(input instanceof Map))throw new IllegalArgumentException();new ConnectionPolicy((Map<?,?>)input);pendingConnection=(Map<?,?>)input;bluetooth=pendingConnection.containsKey("bluetooth");}pendingConnectionResult=result;
                ArrayList<String> missing=new ArrayList<>();if(bluetooth&&Build.VERSION.SDK_INT>=31&&checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)!=PackageManager.PERMISSION_GRANTED)missing.add(Manifest.permission.BLUETOOTH_CONNECT);
                if(Build.VERSION.SDK_INT>=33&&checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED)missing.add(Manifest.permission.POST_NOTIFICATIONS);
                if(missing.isEmpty())prepareConnection();else requestPermissions(missing.toArray(new String[0]),8);
            }catch(Exception invalid){pendingConnection=null;pendingConnectionResult=null;result.error(invalid instanceof ConnectionRuntime.Failure?((ConnectionRuntime.Failure)invalid).code:"transport","连接配置无效",null);}
        });
        remote=new MethodChannel(engine.getDartExecutor().getBinaryMessenger(),"sumoer/remote");
        remote.setMethodCallHandler((call,result)-> {
            if("status".equals(call.method)) { result.success(EasyTierRuntime.status());return; }
            if("release".equals(call.method)) { remoteGeneration.incrementAndGet();if(remoteLease!=null){remoteLease.close();remoteLease=null;}result.success(null);return; }
            if(!"prepare".equals(call.method)){result.notImplemented();return;}
            if(!resumed || !hasWindowFocus()){result.error("remote","请在前台连接远程服务",null);return;}
            final RemotePolicy.Spec spec;
            try { spec=RemotePolicy.parse(call.argument("origin"),call.argument("networkName"),call.argument("networkSecret"),call.argument("peers")); }
            catch(Exception invalid){result.error("remote","远程配对参数无效",null);return;}
            final int generation=remoteGeneration.incrementAndGet();
            // Same pairing can share an existing UI lease; distinct pairing remains protected by active owners.
            new Thread(()-> {
                EasyTierRuntime.Lease acquired=null;
                try {
                    acquired=EasyTierRuntime.acquire(getApplicationContext(),spec);
                    final EasyTierRuntime.Lease lease=acquired;
                    main.post(()-> {
                        if(destroyed || generation!=remoteGeneration.get() || !resumed){lease.close();result.error("cancelled","远程连接请求已取消",null);return;}
                        if(remoteLease!=null)remoteLease.close();remoteLease=lease;
                        Map<String,Object> response=new HashMap<>();response.put("localPort",lease.localPort);result.success(response);
                    });
                } catch(Exception failed){main.post(()->result.error("remote","远程组件连接失败，请检查配对和网络",null));}
            },"sumoer-remote-prepare").start();
        });
        credentials = new MethodChannel(engine.getDartExecutor().getBinaryMessenger(), "sumoer/credentials");
        credentials.setMethodCallHandler((call,result)-> {
            try {
                String context=call.argument("context"); byte[] bytes=call.argument("bytes");
                if(context==null||context.length()>128||bytes==null||bytes.length>1024*1024) throw new IllegalArgumentException();
                javax.crypto.Cipher cipher=javax.crypto.Cipher.getInstance("AES/GCM/NoPadding");
                byte[] aad=("sumoer.client.v1:"+context).getBytes(java.nio.charset.StandardCharsets.UTF_8);
                if("encrypt".equals(call.method)) {
                    cipher.init(javax.crypto.Cipher.ENCRYPT_MODE,CallCredentials.key());cipher.updateAAD(aad);
                    byte[] iv=cipher.getIV(),encrypted=cipher.doFinal(bytes),output=new byte[iv.length+encrypted.length];
                    System.arraycopy(iv,0,output,0,iv.length);System.arraycopy(encrypted,0,output,iv.length,encrypted.length);result.success(output);
                } else if("decrypt".equals(call.method)) {
                    if(bytes.length<28) throw new IllegalArgumentException();
                    cipher.init(javax.crypto.Cipher.DECRYPT_MODE,CallCredentials.key(),new javax.crypto.spec.GCMParameterSpec(128,bytes,0,12));cipher.updateAAD(aad);
                    result.success(cipher.doFinal(bytes,12,bytes.length-12));
                } else result.notImplemented();
            } catch(Exception failed) { result.error("credentials","配对凭据加密或恢复失败，请重新连接",null); }
        });
    }
    private static Object codec(Object value) throws JSONException {
        if (value == JSONObject.NULL) return null;
        if (value instanceof JSONObject) {
            Map<String,Object> map = new HashMap<>(); JSONObject object = (JSONObject)value;
            Iterator<String> keys = object.keys(); while(keys.hasNext()) { String key = keys.next(); map.put(key, codec(object.get(key))); }
            return map;
        }
        if (value instanceof JSONArray) { List<Object> list = new ArrayList<>(); JSONArray array=(JSONArray)value; for(int i=0;i<array.length();i++) list.add(codec(array.get(i))); return list; }
        return value;
    }
    private JSONObject config(MethodCall call) {
        Object value = call.arguments;
        if (value instanceof Map && ((Map<?,?>)value).containsKey("config")) value = ((Map<?,?>)value).get("config");
        if (!(value instanceof Map)) throw new IllegalArgumentException("通话配置无效");
        return new JSONObject((Map<?,?>)value);
    }
    private void command(MethodCall call, MethodChannel.Result result) {
        try {
            switch(call.method) {
                case "attach": result.success(codec(callSnapshot())); if(pendingConfig==null && !startSubmitted) CallService.attach(this, ""); break;
                case "settings": CallService.settings(config(call)); result.success(null); break;
                case "stop":
                    cancelPending("通话请求已取消");
                    if(startSubmitted || CallService.isActive() || CallService.isEnding()) startService(new Intent(this, CallService.class).setAction(CallService.STOP).putExtra("reason", (String)call.argument("reason")));
                    else onEvent(callSnapshot().put("event","state").toString());
                    result.success(null); break;
                case "start":
                    if(CallService.isEnding()) throw new IllegalStateException("上次通话正在释放音频资源，请稍后重试");
                    if(CallService.isActive()) { result.success(codec(CallService.snapshot())); CallService.attach(this, ""); break; }
                    if(pendingConfig != null) throw new IllegalStateException("正在等待通话权限");
                    if(!resumed || !hasWindowFocus() || SystemClock.elapsedRealtime()-lastTouch>15000) throw new IllegalStateException("请在前台点击通话按钮开始");
                    JSONObject next=config(call);
                    String origin=OriginPolicy.origin(next.optString("origin"));
                    if(!OriginPolicy.voiceAllowed(origin,next.optString("url")) || next.optString("sessionId").isEmpty() || next.optString("sessionId").length()>160 || !"deepseek".equals(next.optString("provider"))) throw new IllegalArgumentException("通话地址或模型无效");
                    CallCredentials.validateCookie(next.optString("cookie"));
                    if (next.has("certificateSha256") && !(next.get("certificateSha256") instanceof String)) throw new IllegalArgumentException("Invalid certificate pin");
                    if (LanTlsPolicy.hasPin(next.optString("certificateSha256"))) LanTlsPolicy.validate(next.optString("origin"),next.optString("certificateSha256"));
                    next.put("origin",origin); pendingConfig=next; pendingResult=result;
                    ArrayList<String> missing = new ArrayList<>();
                    if(checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED) missing.add(Manifest.permission.RECORD_AUDIO);
                    if(Build.VERSION.SDK_INT>=33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED) missing.add(Manifest.permission.POST_NOTIFICATIONS);
                    if(missing.isEmpty()) startPending(); else requestPermissions(missing.toArray(new String[0]),7);
                    break;
                case "preview":
                    if(CallService.isActive()) throw new IllegalStateException("请结束通话后试听");
                    if(!resumed) throw new IllegalStateException("请在前台试听");
                    String kind=call.argument("kind");
                    if(!Arrays.asList("connected","ready","end","search-quick","search-deep").contains(kind)) throw new IllegalArgumentException("提示音类型无效");
                    Number gain=call.argument("gain"); double volume=gain==null?.85:gain.doubleValue();
                    if(!Double.isFinite(volume)) throw new IllegalArgumentException("提示音音量无效");
                    if(preview==null) preview=new VoiceCues(this);
                    preview.playAtGain(kind,volume);
                    main.removeCallbacks(closePreview); main.postDelayed(closePreview,10000); result.success(null); break;
                default: result.notImplemented();
            }
        } catch(Exception error) { result.error("native_call", "原生通话请求失败，请检查配置、配对及前台权限", null); }
    }
    private JSONObject callSnapshot() throws JSONException {
        JSONObject status=CallService.snapshot();
        JSONObject pending="closed".equals(status.optString("state"))?com.severin.sumoer.voice.VoiceEngine.pendingRecoverySnapshot(this):new JSONObject();
        for(java.util.Iterator<String> keys=pending.keys();keys.hasNext();){String key=keys.next();status.put(key,pending.get(key));}
        // Service creation and permission UI precede the service's first state.
        // Never report idle while a native start or cleanup still owns the call.
        if ("closed".equals(status.optString("state")) && (pendingConfig!=null || startSubmitted || CallService.isEnding())) status.put("state",CallService.isEnding()?"closing":"connecting");
        return status;
    }
    private final Runnable closePreview=()-> { if(preview!=null) { preview.close(); preview=null; } };
    private void startPending() {
        if(pendingConfig==null) return;
        if(!resumed || checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED || (Build.VERSION.SDK_INT>=33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED)) { cancelPending("麦克风和通知权限未获得，通话未启动"); return; }
        JSONObject next=pendingConfig; MethodChannel.Result result=pendingResult; pendingConfig=null; pendingResult=null;
        try {
            closePreview.run();
            String origin=next.getString("origin"); CallCredentials.put(this,origin,next.getString("cookie"),next.optString("certificateSha256")); next.remove("cookie");
            startForegroundService(new Intent(this,CallService.class).setAction(CallService.START).putExtra("origin",origin).putExtra("config",next.toString()));
            startSubmitted=true;
            result.success(null);
        } catch(Exception unavailable) { result.error("native_call","系统阻止了前台通话，请回到应用重新配对后重试",null); }
    }
    private void cancelPending(String message) { pendingConfig=null; MethodChannel.Result result=pendingResult; pendingResult=null; if(result!=null) result.error("cancelled",message,null); }
    @Override public void onRequestPermissionsResult(int code,String[] permissions,int[] results) {
        super.onRequestPermissionsResult(code,permissions,results);
        if(code==7) { boolean granted=results.length>0; for(int result:results) granted &= result==PackageManager.PERMISSION_GRANTED; if(granted) main.post(this::startPending); else cancelPending("通话权限被拒绝或取消，麦克风未启动"); }
        if(code==8)main.post(this::prepareConnection);
    }
    private void prepareConnection(){
        final Map<?,?> config=pendingConnection;final boolean restore=pendingRestore;pendingRestore=false;final MethodChannel.Result result=pendingConnectionResult;pendingConnection=null;pendingConnectionResult=null;if(result==null)return;
        if(!resumed||destroyed){result.error("cancelled","连接已取消",null);return;}
        final long permit=ConnectionRuntime.authorizePrepare();
        new Thread(()->{try{Map<String,Object> response=restore?ConnectionRuntime.restore(getApplicationContext(),permit):ConnectionRuntime.prepare(getApplicationContext(),config,permit);main.post(()->result.success(response));}catch(Exception failed){String code=ConnectionRuntime.categorize(failed).code;main.post(()->result.error(code,"连接不可用，请检查配对和网络",null));}},"sumoer-connection-prepare").start();
    }
    @Override public void state(Map<String,Object> value){main.post(()->{if("silence".equals(value.get("reason"))||"stop".equals(value.get("reason"))){remoteGeneration.incrementAndGet();if(remoteLease!=null){remoteLease.close();remoteLease=null;}}if(connection!=null)connection.invokeMethod("state",value);});}
    @Override public void onEvent(String event) { main.post(()-> { try { JSONObject value=new JSONObject(event); if("state".equals(value.optString("event")) && "closed".equals(value.optString("state"))) startSubmitted=false; } catch(JSONException ignored) {} if(channel!=null) channel.invokeMethod("event",event); }); }
    @Override public boolean dispatchTouchEvent(MotionEvent event) { if(event.getActionMasked()==MotionEvent.ACTION_UP) lastTouch=SystemClock.elapsedRealtime(); return super.dispatchTouchEvent(event); }
    @Override protected void onResume() { super.onResume(); resumed=true; try { PendingSessionEnds.schedule(this); } catch(RuntimeException unavailable) { CallService.notifyEndSync(-1,"通话结束标记暂时无法同步，已保留记录"); } }
    @Override protected void onPause() { resumed=false; closePreview.run(); super.onPause(); }
    @Override protected void onStop() { remoteGeneration.incrementAndGet(); cancelPending("应用已离开前台，通话请求已取消"); super.onStop(); }
    @Override protected void onDestroy() { destroyed=true;ConnectionRuntime.unsubscribe(this);if(connection!=null){connection.setMethodCallHandler(null);connection=null;}remoteGeneration.incrementAndGet();if(remoteLease!=null){remoteLease.close();remoteLease=null;}if(remote!=null)remote.setMethodCallHandler(null); cancelPending("界面已关闭，通话请求已取消"); CallService.unsubscribe(this); if(channel!=null) channel.setMethodCallHandler(null); if(credentials!=null)credentials.setMethodCallHandler(null); channel=null; closePreview.run(); super.onDestroy(); }
}
