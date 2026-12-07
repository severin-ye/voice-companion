package com.severin.sumoer.voice;

import android.content.Context;
import android.media.*;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.NoiseSuppressor;
import android.os.SystemClock;
import android.util.Base64;
import okhttp3.*;
import org.json.JSONObject;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;

/** Native call lifetime. A foreground microphone service must own this instance. */
public final class VoiceEngine implements AutoCloseable {
    public interface Listener { void onEvent(JSONObject event); }
    private final Context context;
    private final JSONObject config;
    private final String cookie, sessionId;
    private final Listener listener;
    private final ScheduledExecutorService control=Executors.newSingleThreadScheduledExecutor(r->new Thread(r,"sumoer-voice-control"));
    private final OkHttpClient client=new OkHttpClient.Builder().pingInterval(20,TimeUnit.SECONDS).connectTimeout(8,TimeUnit.SECONDS).readTimeout(15,TimeUnit.SECONDS).build();
    private final UtteranceSegmenter segmenter;
    private final CaptureStartGate captureStartGate=new CaptureStartGate();
    private final AtomicInteger pendingBytes=new AtomicInteger();
    private final AtomicInteger pendingMessages=new AtomicInteger();
    private final AtomicInteger pendingMessageCount=new AtomicInteger();
    private final Map<String,Candidate> candidates=new HashMap<>();
    private final Set<String> cancelled=new HashSet<>();
    private final AudioManager manager;
    private AudioFocusRequest focus;
    private int previousMode;
    private volatile WebSocket socket;
    private volatile AudioRecord recorder;
    private AcousticEchoCanceler aec;
    private NoiseSuppressor ns;
    private Thread captureThread;
    private PcmPlayer player;
    private VoiceCues cues;
    private volatile boolean closed, closing, connected;
    private boolean started,greeted,userSpeaking,assistantOutputStarted;
    private volatile String state="closed";
    private volatile long startedAt;
    private long lastActivity=SystemClock.elapsedRealtime();
    private int reconnects;
    private String activeResponse,searchOperation,searchKind;
    private JSONObject cueSettings;
    private volatile boolean autoEnd;
    private volatile boolean sleepMode;
    private volatile int contextRounds;
    private static final class Candidate {
        final String response; ScheduledFuture<?> timeout;
        Candidate(String response) { this.response=response; }
    }
    public VoiceEngine(Context context, JSONObject config, String cookie, Listener listener) {
        this.context=context.getApplicationContext(); this.config=copy(config); this.cookie=cookie; this.listener=listener;
        sessionId=config.optString("sessionId");
        if (sessionId.isEmpty() || sessionId.length()>160) throw new IllegalArgumentException("Invalid session ID");
        manager=(AudioManager)this.context.getSystemService(Context.AUDIO_SERVICE);
        applySettings(config);
        segmenter=new UtteranceSegmenter(sessionId,new UtteranceSegmenter.Sink() {
            public void onStart(String id) { post(()->speechStart(id)); }
            public void onSegment(String id, byte[] pcm, boolean append, long endedAt) {
                if (pendingBytes.addAndGet(pcm.length)>1024*1024) { pendingBytes.addAndGet(-pcm.length); post(()->fatal("语音发送处理积压，通话已停止")); return; }
                post(()-> { try {
                    JSONObject message=metadata("utterance"); put(message,"utteranceId",id); put(message,"audio",Base64.encodeToString(pcm,Base64.NO_WRAP));
                    put(message,"append",append); put(message,"finalize",false); put(message,"endedAt",endedAt); attachCandidate(message,id); send(message);
                } finally { Arrays.fill(pcm,(byte)0); pendingBytes.addAndGet(-pcm.length); } });
            }
            public void onFinalize(String id,long endedAt) { post(()-> {
                userSpeaking=false;
                JSONObject message=json("type","utterance_finalize","sessionId",sessionId,"utteranceId",id,"endedAt",endedAt); attachCandidate(message,id); send(message);
                Candidate candidate=candidates.get(id);
                if (candidate!=null) candidate.timeout=control.schedule(()->abandon(id),10,TimeUnit.SECONDS);
                playCue("end");
            }); }
        });
    }
    public void start() { post(this::startInternal); }
    public void updateSettings(JSONObject settings) { JSONObject value=copy(settings); post(()->applySettings(value)); }
    public JSONObject snapshot() { return json("state",state,"sessionId",sessionId,"startedAt",startedAt,"provider","deepseek","autoEnd",autoEnd,"sleepMode",sleepMode,"contextRounds",contextRounds); }
    private void applySettings(JSONObject settings) {
        autoEnd=settings.optBoolean("autoEnd",autoEnd); sleepMode=settings.optBoolean("sleepMode",sleepMode);
        contextRounds=Math.max(1,Math.min(500,settings.optInt("contextRounds",contextRounds==0?50:contextRounds)));
        if (settings.optJSONObject("voiceCueSettings")!=null) cueSettings=copy(settings.optJSONObject("voiceCueSettings"));
        if (cueSettings==null) cueSettings=new JSONObject();
        if (cues!=null) cues.stop();
    }
    private void startInternal() {
        if (started || closed || closing) return;
        started=true; startedAt=System.currentTimeMillis(); lastActivity=SystemClock.elapsedRealtime();
        try {
            validateEndpoint(); previousMode=manager.getMode();
            focus=new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(PcmPlayer.attributes())
                .setOnAudioFocusChangeListener(change->{ if (change<0) post(()->fatal("音频焦点已失去，语音通话已停止")); }).build();
            if (manager.requestAudioFocus(focus)!=AudioManager.AUDIOFOCUS_REQUEST_GRANTED) throw new IllegalStateException("Audio focus denied");
            manager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            cues=new VoiceCues(context);
            player=new PcmPlayer(new PcmPlayer.Sink() {
                public void receipt(String type,String response,int sequence,int bytes) {
                    JSONObject message=json("type",type,"responseId",response);
                    if (sequence>=0) { put(message,"sequence",sequence); put(message,"playedBytes",bytes); }
                    // AudioTrack cancellation must send its final hardware progress
                    // synchronously before interruption_commit or socket close.
                    WebSocket output=socket;
                    if (connected && output!=null && !closed && !output.send(message.toString())) post(()->fatal("语音播放回执发送失败"));
                    if (type.equals("playback_complete")) post(()-> { if (response.equals(activeResponse)) { activeResponse=null; playCue("ready"); } });
                }
                public void failed() { post(()->fatal("语音播放失败，通话已停止")); }
            });
            connect();
            control.scheduleAtFixedRate(()-> {
                if (!closed && autoEnd && SystemClock.elapsedRealtime()-lastActivity>=600000) shutdown("silence");
                if (!closed && connected && searchKind!=null && !userSpeaking && candidates.isEmpty()) playCue(searchKind);
            },1,3,TimeUnit.SECONDS);
        } catch (Exception error) { fatal("原生语音未能启动，请检查麦克风权限和本地语音资源"); }
    }
    private HttpUrl validateEndpoint() {
        String url=config.optString("url");
        if (!url.startsWith("wss://")) throw new IllegalArgumentException("Voice endpoint must use WSS");
        HttpUrl endpoint=HttpUrl.get("https://"+url.substring(6));
        if (!endpoint.encodedPath().equals("/api/voice") || !endpoint.username().isEmpty() || !endpoint.password().isEmpty() || endpoint.query()!=null || endpoint.fragment()!=null) throw new IllegalArgumentException("Invalid voice endpoint");
        return endpoint;
    }
    private void connect() {
        if (closed || closing) return;
        state("connecting",null); HttpUrl endpoint=validateEndpoint();
        String origin=endpoint.newBuilder().encodedPath("/").build().toString(); origin=origin.substring(0,origin.length()-1);
        Request.Builder request=new Request.Builder().url(config.optString("url")).header("Origin",origin);
        if (cookie!=null && !cookie.isEmpty()) request.header("Cookie",cookie);
        socket=client.newWebSocket(request.build(),new WebSocketListener() {
            @Override public void onOpen(WebSocket ws,Response response) { post(()-> {
                if (closed || closing || socket!=ws) { ws.close(1000,"closed"); return; }
                connected=true; state("connected",null);
                if (!greeted) { greeted=true; send(metadata("greeting")); }
                startCapture();
            }); }
            @Override public void onMessage(WebSocket ws,String text) {
                if (text.length()>8*1024*1024 || pendingMessageCount.incrementAndGet()>128 || pendingMessages.addAndGet(text.length())>12*1024*1024) {
                    ws.cancel(); post(()->fatal("语音响应积压或过大，通话已停止")); return;
                }
                post(()-> { try { if (socket==ws && !closed && !closing) handle(text); } finally { pendingMessages.addAndGet(-text.length()); pendingMessageCount.decrementAndGet(); } });
            }
            @Override public void onFailure(WebSocket ws,Throwable t,Response response) { post(()->disconnected(ws)); }
            @Override public void onClosed(WebSocket ws,int code,String reason) { post(()->disconnected(ws)); }
            @Override public void onClosing(WebSocket ws,int code,String reason) { ws.close(code,null); }
        });
    }
    private void disconnected(WebSocket ws) {
        if (closed || closing || socket!=ws) return;
        connected=false; socket=null; stopCapture(); segmenter.clear(); clearCandidates();
        activeResponse=null; assistantOutputStarted=false; userSpeaking=false; searchKind=null; if (player!=null) player.cancel(); if (cues!=null) cues.stop();
        if (++reconnects>2) { fatal("语音连接中断，重连未成功，通话已停止"); return; }
        state("connecting",null); control.schedule(this::connect,reconnects*2L,TimeUnit.SECONDS);
    }
    private void startCapture() {
        if (closed || closing || recorder!=null) return;
        try {
            int minimum=AudioRecord.getMinBufferSize(16000,AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT);
            if (minimum<=0) throw new IllegalStateException("Unsupported microphone format");
            recorder=new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION,16000,AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT,Math.max(minimum,1024*10));
            if (recorder.getState()!=AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("Microphone unavailable");
            if (AcousticEchoCanceler.isAvailable()) { aec=AcousticEchoCanceler.create(recorder.getAudioSessionId()); if (aec!=null) aec.setEnabled(true); }
            if (NoiseSuppressor.isAvailable()) { ns=NoiseSuppressor.create(recorder.getAudioSessionId()); if (ns!=null) ns.setEnabled(true); }
            SileroVad vad=new SileroVad(context);
            AudioRecord source=recorder;
            try {
                if (!captureStartGate.tryStart(()->!closed && !closing && connected && recorder==source,source::startRecording)) {
                    vad.close(); return;
                }
            } catch (RuntimeException error) { vad.close(); throw error; }
            captureThread=new Thread(()->capture(source,vad),"sumoer-microphone"); captureThread.start();
        } catch (Exception error) { fatal("麦克风启动失败，通话已停止"); }
    }
    private void capture(AudioRecord source,SileroVad detector) {
        try (SileroVad vad=detector) {
            short[] samples=new short[512]; int offset=0; long lastLevel=0; long frameAt=System.currentTimeMillis();
            long streamClock=SystemClock.elapsedRealtime(); long frames=0;
            while (!closed && !closing && connected && recorder==source) {
                int n=source.read(samples,offset,512-offset,AudioRecord.READ_BLOCKING);
                if (n<=0) { if (!closed && !closing && connected && recorder==source) throw new IllegalStateException("Microphone read failed"); break; }
                offset+=n; if (offset!=512) continue; offset=0;
                long before=SystemClock.elapsedRealtime(); float probability=vad.probability(samples);
                frames++;
                if (SystemClock.elapsedRealtime()-before>320 || SystemClock.elapsedRealtime()-streamClock-frames*32>320) throw new IllegalStateException("VAD processing delayed");
                byte[] bytes=new byte[1024]; double energy=0;
                for (int i=0;i<512;i++) { bytes[i*2]=(byte)samples[i]; bytes[i*2+1]=(byte)(samples[i]>>8); energy+=(double)samples[i]*samples[i]/1073741824d; }
                frameAt+=32;
                if (connected && !closed && !closing && recorder==source) segmenter.push(bytes,probability,frameAt);
                if (before-lastLevel>=100) { lastLevel=before; double level=Math.min(1,Math.sqrt(energy/512)*6); post(()->emit(json("event","level","level",level))); }
            }
            Arrays.fill(samples,(short)0);
        } catch (Exception error) { if (!closed && !closing && connected && recorder==source) post(()->fatal("本地人声检测失败，通话已停止")); }
    }
    private void speechStart(String id) {
        if (!connected || closed) return;
        userSpeaking=true;
        cues.stop();
        if (activeResponse!=null && assistantOutputStarted && !candidates.containsKey(id)) { candidates.put(id,new Candidate(activeResponse)); player.pause(activeResponse); }
    }
    private void attachCandidate(JSONObject message,String id) { Candidate c=candidates.get(id); if (c!=null) put(message,"interruptionResponseId",c.response); }
    private void abandon(String id) {
        Candidate c=candidates.remove(id); if (c==null) return;
        if (c.timeout!=null) c.timeout.cancel(false);
        send(json("type","interruption_abandon","responseId",c.response,"utteranceId",id));
        if (candidates.isEmpty() && c.response.equals(activeResponse)) player.resume();
    }
    private void handle(String raw) {
        try {
            JSONObject message=new JSONObject(raw); String type=message.optString("type"), id=message.optString("responseId");
            if (cancelled.contains(id) && !type.equals("interrupted") && !type.equals("interruption_result") &&
                !(type.equals("transcript") && message.optString("role").equals("user"))) return;
            if (type.equals("interruption_result")) {
                String uid=message.optString("utteranceId"); Candidate c=candidates.get(uid);
                InterruptionDecision.Action decision=InterruptionDecision.evaluate(c==null?null:c.response,id,message.optBoolean("confirmed"),message.optString("reason"));
                if (decision!=InterruptionDecision.Action.IGNORE) {
                    if (decision==InterruptionDecision.Action.COMMIT) {
                        if (c.timeout!=null) c.timeout.cancel(false); candidates.remove(uid);
                        player.cancel(); cancelled.add(id); activeResponse=null; assistantOutputStarted=false;
                        send(json("type","interruption_commit","responseId",id,"utteranceId",uid));
                    } else abandon(uid);
                }
            } else if (type.equals("audio")) {
                if (cancelled.contains(id) || (!id.equals(activeResponse) && activeResponse!=null)) return;
                if (!message.optString("format").equals("pcm_s16le") || message.optInt("sampleRate",24000)!=24000) throw new IllegalArgumentException("Unsupported output format");
                if (id.isEmpty()) throw new IllegalArgumentException("Missing response ID");
                activeResponse=id; assistantOutputStarted=true; searchKind=null; cues.stop();
                player.enqueue(id,message.optInt("sequence",-1),Base64.decode(message.getString("audio"),Base64.DEFAULT)); return;
            } else if (type.equals("status")) {
                if (cancelled.contains(id)) return;
                String stage=message.optString("stage");
                if (!id.isEmpty() && (message.optString("state").equals("thinking") || message.optString("state").equals("speaking"))) {
                    if (!id.equals(activeResponse)) assistantOutputStarted=false;
                    activeResponse=id;
                    if (message.optString("state").equals("speaking")) assistantOutputStarted=true;
                }
                if (stage.equals("search_plan") || stage.equals("search_quick") || stage.equals("search_read") || stage.equals("search_deep")) {
                    searchOperation=message.optString("searchOperationId"); searchKind=(stage.equals("search_read") || stage.equals("search_deep"))?"search-deep":"search-quick"; if (!userSpeaking) playCue(searchKind);
                } else if ((stage.equals("search_complete") && message.optString("searchOperationId").equals(searchOperation)) || message.optString("state").equals("listening")) { searchKind=null; cues.stop(); }
            } else if (type.equals("response_end")) { if (!cancelled.contains(id)) player.end(id); }
            else if (type.equals("interrupted")) { if (id.equals(activeResponse)) { player.cancel(); activeResponse=null; clearCandidates(); } cancelled.add(id); }
            else if (type.equals("error")) { for (String uid:new ArrayList<>(candidates.keySet())) abandon(uid); searchKind=null; cues.stop(); }
            else if (type.equals("transcript") && message.optString("role").equals("user") && message.optBoolean("final")) lastActivity=SystemClock.elapsedRealtime();
            else if (type.equals("transcript") && message.optString("role").equals("assistant") && !message.optString("text").isEmpty()) assistantOutputStarted=true;
            if (cancelled.size()>256) { fatal("通话响应数量已达保护上限，请重新连接"); return; }
            emit(json("event","message","message",message));
        } catch (Exception error) { fatal("语音协议或播放数据异常，通话已停止"); }
    }
    private void playCue(String kind) { if (cues==null || closed) return; try { cues.play(kind,cueSettings,sleepMode); } catch (Exception e) { emit(json("event","message","message",json("type","error","message","提示音资源未能播放","code","cue_unavailable"))); } }
    private JSONObject metadata(String type) { return json("type",type,"sessionId",sessionId,"provider","deepseek","sleepMode",sleepMode,"contextRounds",contextRounds); }
    private void send(JSONObject message) { if (!connected || socket==null || closed) return; if (socket.queueSize()>4*1024*1024 || !socket.send(message.toString())) fatal("语音发送失败，通话已停止"); }
    private void state(String value,String reason) { state=value; JSONObject event=json("event","state","state",value,"sessionId",sessionId,"startedAt",startedAt); if (reason!=null) put(event,"reason",reason); emit(event); }
    private void emit(JSONObject event) { try { listener.onEvent(event); } catch (RuntimeException ignored) { /* UI observer must not own the audio lifetime. */ } }
    private void fatal(String message) { if (closed) return; emit(json("event","message","message",json("type","error","message",message))); shutdown("manual"); }
    private void clearCandidates() { for (Candidate c:candidates.values()) if (c.timeout!=null) c.timeout.cancel(false); candidates.clear(); }
    private void stopCapture() {
        AudioRecord old=recorder; recorder=null;
        if (old!=null) safely(old::stop);
        if (captureThread!=null && captureThread!=Thread.currentThread()) try { captureThread.join(1500); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        captureThread=null;
        if (old!=null) safely(old::release);
        AcousticEchoCanceler oldAec=aec; aec=null; if (oldAec!=null) safely(oldAec::release);
        NoiseSuppressor oldNs=ns; ns=null; if (oldNs!=null) safely(oldNs::release);
    }
    private void shutdown(String reason) {
        if (closed) return;
        closing=true;
        captureStartGate.close(()-> { AudioRecord source=recorder; if (source!=null) safely(source::stop); });
        // Receipt collection is synchronous; queued receipt callbacks below are
        // allowed to drain before the socket is closed.
        if (player!=null) safely(player::cancel);
        closed=true; connected=false;
        try {
            safely(this::stopCapture); safely(segmenter::clear); safely(this::clearCandidates);
            if (cues!=null) safely(cues::close); if (player!=null) safely(player::close);
            WebSocket oldSocket=socket; socket=null;
            if (oldSocket!=null) safely(()-> { if (!oldSocket.close(1000,"call ended")) oldSocket.cancel(); });
            safely(()->client.dispatcher().executorService().shutdown()); safely(()->client.connectionPool().evictAll());
            if (focus!=null) { safely(()->manager.abandonAudioFocusRequest(focus)); safely(()->manager.setMode(previousMode)); }
        } finally {
            try { state("closed",reason); } finally { control.shutdownNow(); }
        }
    }
    @Override public void close() {
        if (closed || closing) return;
        // Fence callbacks immediately, before the serial executor drains. The
        // service retains its foreground/wake lifetime until our closed event.
        closing=true;
        captureStartGate.close(()-> { AudioRecord source=recorder; if (source!=null) safely(source::stop); });
        if (player!=null) safely(player::cancel);
        connected=false;
        post(()->shutdown("manual"));
    }
    private void post(Runnable task) { if (control.isShutdown()) return; try { control.execute(task); } catch (RejectedExecutionException ignored) {} }
    private static JSONObject copy(JSONObject value) { try { return new JSONObject(value.toString()); } catch (Exception e) { throw new IllegalArgumentException("Invalid settings"); } }
    private static JSONObject json(Object... values) { JSONObject result=new JSONObject(); for (int i=0;i<values.length;i+=2) put(result,(String)values[i],values[i+1]); return result; }
    private static void put(JSONObject value,String key,Object item) { try { value.put(key,item); } catch (Exception e) { throw new IllegalArgumentException("Invalid voice payload"); } }
    private static void safely(Runnable cleanup) { try { cleanup.run(); } catch (RuntimeException ignored) { /* Continue releasing independent call resources. */ } }
}
