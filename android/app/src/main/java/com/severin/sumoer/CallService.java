package com.severin.sumoer;

import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.os.*;
import com.severin.sumoer.voice.VoiceEngine;
import org.json.*;
import java.util.*;

/** Owns the single call independently of the Activity/WebView lifetime. */
public final class CallService extends Service {
    public static final String START = "com.severin.sumoer.START", STOP = "com.severin.sumoer.STOP";
    private static final Object LOCK = new Object();
    private static final Set<Sink> sinks = new HashSet<>();
    private static final ArrayDeque<String> backlog = new ArrayDeque<>();
    private static String state = "closed", sessionId = "";
    private static long startedAt;
    private static JSONObject publicConfig = new JSONObject();
    private static CallService active;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private VoiceEngine engine;
    private PowerManager.WakeLock wakeLock;
    private String cookie, origin, endReason = "manual";
    private boolean ending, finished, startedCall;
    public interface Sink { void onEvent(String json); }
    private static JSONObject json(Object... pairs) {
        JSONObject result = new JSONObject();
        try { for (int i = 0; i < pairs.length; i += 2) result.put((String)pairs[i], pairs[i + 1]); } catch (JSONException ignored) { }
        return result;
    }
    public static JSONObject snapshot() {
        synchronized (LOCK) { return json("state", state, "sessionId", sessionId, "startedAt", startedAt, "config", publicConfig); }
    }
    public static boolean isActive() { synchronized (LOCK) { return !state.equals("closed"); } }
    public static boolean isEnding() { CallService service=active; return service!=null && service.ending; }
    public static void subscribe(Sink sink) { synchronized (LOCK) { sinks.add(sink); } }
    public static void unsubscribe(Sink sink) { synchronized (LOCK) { sinks.remove(sink); } }
    public static void notifyEndSync(int count,String error) {
        String message=json("event","session_end_sync","pending",count,"message",error).toString();
        List<Sink> targets; synchronized(LOCK) { targets=new ArrayList<>(sinks); }
        for(Sink sink:targets) sink.onEvent(message);
    }
    public static void attach(Sink sink, String requestId) {
        List<String> events;
        synchronized (LOCK) { events = new ArrayList<>(backlog); }
        JSONObject status = snapshot();
        try { status.put("event", "state"); status.put("requestId", requestId); } catch (JSONException ignored) { }
        sink.onEvent(status.toString());
        for (String event : events) sink.onEvent(event);
    }
    public static void settings(JSONObject settings) {
        CallService service = active;
        if (service != null) service.handler.post(() -> {
            if (service.engine == null || service.ending) return;
            service.engine.updateSettings(settings);
            synchronized (LOCK) {
                for (String key : new String[]{"sleepMode", "contextRounds", "voiceCueSettings", "autoEnd"})
                    if (settings.has(key)) try { publicConfig.put(key, settings.get(key)); } catch (JSONException ignored) { }
            }
            service.emitState(state);
        });
    }
    private void emit(JSONObject event) {
        List<Sink> targets;
        synchronized (LOCK) {
            if ("message".equals(event.optString("event"))) {
                JSONObject message = event.optJSONObject("message");
                String type = message == null ? "" : message.optString("type");
                if (!type.contains("audio") && message != null && !message.has("audio")) {
                    String encoded = event.toString();
                    if (encoded.length() <= 65536) { backlog.addLast(encoded); while (backlog.size() > 100) backlog.removeFirst(); }
                }
            }
            targets = new ArrayList<>(sinks);
        }
        for (Sink target : targets) target.onEvent(event.toString());
    }
    private void emitState(String next) {
        synchronized (LOCK) { state = next; }
        JSONObject event = snapshot();
        try { event.put("event", "state"); } catch (JSONException ignored) { }
        emit(event);
    }
    @Override public void onCreate() { super.onCreate(); active = this; }
    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) { stopSelf(); return START_NOT_STICKY; }
        if (STOP.equals(intent.getAction())) { endReason = "silence".equals(intent.getStringExtra("reason")) ? "silence" : "manual"; finishCall(); return START_NOT_STICKY; }
        if (ending) { emit(json("event","error","message","上次通话正在释放音频资源，请稍后重试")); return START_NOT_STICKY; }
        if (!START.equals(intent.getAction())) return START_NOT_STICKY;
        if (engine != null || ending) return START_NOT_STICKY;
        try {
            JSONObject config = new JSONObject(intent.getStringExtra("config"));
            origin = OriginPolicy.origin(intent.getStringExtra("origin"));
            if (!OriginPolicy.voiceAllowed(origin, config.optString("url")) || config.optString("sessionId").isEmpty()) throw new IllegalArgumentException();
            cookie = android.webkit.CookieManager.getInstance().getCookie(origin);
            synchronized (LOCK) {
                sessionId = config.getString("sessionId"); startedAt = System.currentTimeMillis(); backlog.clear();
                publicConfig = new JSONObject();
                for (String key : new String[]{"url", "sessionId", "provider", "sleepMode", "contextRounds", "voiceCueSettings", "autoEnd"}) if (config.has(key)) publicConfig.put(key, config.get(key));
            }
            startCallNotification();
            startedCall = true;
            PowerManager manager = (PowerManager)getSystemService(POWER_SERVICE);
            wakeLock = manager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sumoer:voice");
            wakeLock.setReferenceCounted(false);
            renewWakeLock.run();
            emitState("connecting");
            engine = new VoiceEngine(this, config, cookie, event -> handler.post(() -> {
                if ("state".equals(event.optString("event"))) {
                    String next = event.optString("state");
                    if ("closed".equals(next)) {
                        if (!ending) endReason = "silence".equals(event.optString("reason")) ? "silence" : "manual";
                        ending=true; engine=null; completeFinish(); return;
                    }
                    if (ending) return;
                    if ("connected".equals(next) || "connecting".equals(next)) emitState(next);
                } else if (!ending) emit(event);
            }));
            engine.start();
        } catch (Exception error) { emit(json("event", "error", "message", "原生通话启动失败，请检查连接及麦克风权限")); finishCall(); }
        return START_NOT_STICKY;
    }
    private final Runnable renewWakeLock = new Runnable() {
        @Override public void run() {
            if (ending || wakeLock == null) return;
            wakeLock.acquire(10 * 60 * 1000L);
            handler.postDelayed(this, 5 * 60 * 1000L);
        }
    };
    private void startCallNotification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel("voice", "语音通话", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, CallService.class).setAction(STOP), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(this, "voice").setSmallIcon(com.severin.sumoer.R.drawable.ic_sumoer).setContentTitle("语音陪伴助手正在通话")
            .setContentText("锁屏后继续，点击挂断结束通话").setContentIntent(open).setOngoing(true).setCategory(Notification.CATEGORY_CALL)
            .addAction(new Notification.Action.Builder(null, "挂断", stop).build()).build();
        if (Build.VERSION.SDK_INT >= 30) startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE | ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(1, notification);
    }
    private void finishCall() {
        if (ending) return;
        ending = true;
        handler.removeCallbacks(renewWakeLock);
        if (engine != null) { engine.close(); return; }
        completeFinish();
    }
    private void completeFinish() {
        if (finished) return;
        finished=true;
        handler.removeCallbacks(renewWakeLock);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        String id; synchronized (LOCK) { id = sessionId; }
        // Persist before returning the call to idle. A constrained HTTP job
        // survives lost connectivity and process death without reopening audio.
        if (startedCall && origin != null && !id.isEmpty()) {
            try { PendingSessionEnds.enqueue(this,origin,id,endReason); }
            catch(RuntimeException failed) { notifyEndSync(-1,failed.getMessage()); }
        }
        emitState("closed");
        cookie = null;
        stopForeground(STOP_FOREGROUND_REMOVE); stopSelf();
    }
    @Override public void onDestroy() { finishCall(); if (active == this) active = null; super.onDestroy(); }
    @Override public void onTaskRemoved(Intent rootIntent) { /* User may dismiss the UI while continuing the call. */ }
}
