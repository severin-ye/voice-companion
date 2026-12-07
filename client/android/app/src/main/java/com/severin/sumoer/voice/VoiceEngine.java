package com.severin.sumoer.voice;

import android.content.Context;
import android.media.*;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.NoiseSuppressor;
import android.os.SystemClock;
import android.util.Base64;
import okhttp3.*;
import com.severin.sumoer.LanTls;
import com.severin.sumoer.CallDiagnostics;
import com.severin.sumoer.CallEventJournal;
import org.json.JSONObject;
import org.json.JSONArray;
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
    private final OkHttpClient client;
    private final UtteranceSegmenter segmenter;
    private final CaptureStartGate captureStartGate=new CaptureStartGate();
    private final CaptureTurnFence captureTurns=new CaptureTurnFence();
    private final AtomicInteger pendingBytes=new AtomicInteger();
    private final AtomicInteger pendingMessages=new AtomicInteger();
    private final AtomicInteger pendingMessageCount=new AtomicInteger();
    private final Map<String,Candidate> candidates=new HashMap<>();
    private final ProvisionalPlaybackPause provisionalPause=new ProvisionalPlaybackPause();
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
    private final PlaybackLatency playbackLatency=new PlaybackLatency();
    private final CallRecoveryPolicy recovery=new CallRecoveryPolicy();
    private final VoiceRecovery durable;
    private volatile boolean reliable,attached;
    private boolean restored, playbackGapDiagnostics;
    private int connectionGeneration;
    private final Map<String,Integer> chunkCounts=new HashMap<>(),audioOffsets=new ConcurrentHashMap<>();
    private final Set<String> enqueuedAudio=new HashSet<>();
    public static JSONObject pendingRecoverySnapshot(Context context){return VoiceRecovery.pending(new java.io.File(context.getFilesDir(),"voice-recovery"));}
    private volatile boolean focusSuspended,captureSuspended;
    private final String diagnosticCall=UUID.randomUUID().toString().substring(0,8);
    private String diagnosticReason="manual";
    private int lastRouteType=-1;
    private AudioDeviceCallback routeCallback;
    private android.net.ConnectivityManager.NetworkCallback networkCallback;
    private String activeResponse,searchOperation,searchKind,recordingUtterance;
    private JSONObject cueSettings;
    private volatile boolean autoEnd;
    private volatile int autoEndMinutes=10;
    private volatile String interruptionSensitivity="sensitive";
    private volatile boolean sleepMode;
    private volatile int contextRounds;
    private volatile double speechVolume=1;
    private static final class Candidate {
        final String response; ScheduledFuture<?> timeout; int timeoutGeneration;
        Candidate(String response) { this.response=response; }
    }
    public VoiceEngine(Context context, JSONObject config, String cookie, Listener listener) {
        this.context=context.getApplicationContext(); this.config=copy(config); this.cookie=cookie; this.listener=listener;
        client=LanTls.configure(new OkHttpClient.Builder().pingInterval(20,TimeUnit.SECONDS).connectTimeout(8,TimeUnit.SECONDS).readTimeout(15,TimeUnit.SECONDS), config.optString("origin"), config.optString("certificateSha256")).build();
        sessionId=config.optString("sessionId");
        if (sessionId.isEmpty() || sessionId.length()>160) throw new IllegalArgumentException("Invalid session ID");
        durable=new VoiceRecovery(new java.io.File(this.context.getFilesDir(),"voice-recovery"),config,VoicePreferences.recoveryCacheMiB(config.opt("recoveryCacheMiB")));
        greeted=durable.greeted();captureSuspended="true".equals(durable.journal.get("captureSuspended"));
        JSONObject unfinished=durable.interruptedCapture();if(unfinished!=null)durable.stage(unfinished);
        recovery.setWindow(VoicePreferences.recoveryWindowSeconds(config.opt("recoveryWindowSeconds"))*1000L);
        manager=(AudioManager)this.context.getSystemService(Context.AUDIO_SERVICE);
        CallDiagnostics.init(this.context);
        applySettings(config);
        segmenter=new UtteranceSegmenter(sessionId,new UtteranceSegmenter.Sink() {
            public void onLastVoice(String id,long monotonicMs) { playbackLatency.voice(id,monotonicMs); }
            public void onStart(String id) { post(()->{durable.journal.put("utteranceSequence",id.substring(id.lastIndexOf(':')+1));speechStart(id);}); }
            public void onSegment(String id, byte[] pcm, boolean append, long endedAt) {
                if (pendingBytes.addAndGet(pcm.length)>1024*1024) { pendingBytes.addAndGet(-pcm.length); post(()->fatal("capture_queue_exhausted","语音发送处理积压，通话已停止")); return; }
                post(()-> { try {
                    if(!captureTurns.accepts(id))return;
                    JSONObject message=metadata("utterance"); put(message,"utteranceId",id); put(message,"audio",Base64.encodeToString(pcm,Base64.NO_WRAP));
                    put(message,"chunkIndex",chunkCounts.merge(id,1,Integer::sum)-1); put(message,"append",append); put(message,"finalize",false); put(message,"endedAt",endedAt); attachCandidate(message,id); send(message);
                } finally { Arrays.fill(pcm,(byte)0); pendingBytes.addAndGet(-pcm.length); } });
            }
            public void onFinalize(String id,long endedAt) { post(()-> {
                if(!captureTurns.accepts(id))return;
                if (id.equals(recordingUtterance)) { recordingUtterance=null; userSpeaking=false; }
                JSONObject message=json("type","utterance_finalize","sessionId",sessionId,"utteranceId",id,"chunkCount",chunkCounts.getOrDefault(id,0),"endedAt",endedAt); attachCandidate(message,id); send(message);
                Candidate candidate=candidates.get(id);
                if (candidate!=null) {
                    if (candidate.timeout!=null) candidate.timeout.cancel(false);
                    long remaining=provisionalPause.finalized(candidate.response,id,SystemClock.elapsedRealtime());
                    // An earlier candidate may already have cancelled this reply while
                    // the next sentence was recording. Keep its ASR metadata bounded too.
                    if (remaining<0) remaining=ProvisionalPlaybackPause.RECOGNITION_TIMEOUT_MS;
                    int generation=++candidate.timeoutGeneration;
                    candidate.timeout=control.schedule(()->expireCandidate(id,generation),remaining,TimeUnit.MILLISECONDS);
                }
                playCue("end");
            }); }
        },durable.journal.get("utteranceSequence")==null?0:Long.parseLong(durable.journal.get("utteranceSequence")));
        segmenter.setSensitivity(interruptionSensitivity);
    }
    public void start() { post(this::startInternal); }
    public void updateSettings(JSONObject settings) { JSONObject value=copy(settings); post(()->applySettings(value)); }
    public JSONObject snapshot() { return json("state",state,"sessionId",sessionId,"startedAt",startedAt,"provider","deepseek","autoEnd",autoEnd,"autoEndMinutes",autoEndMinutes,"interruptionSensitivity",interruptionSensitivity,"sleepMode",sleepMode,"contextRounds",contextRounds,"speechVolume",speechVolume); }
    private void applySettings(JSONObject settings) {
        if(settings.has("recoveryWindowSeconds")) recovery.setWindow(VoicePreferences.recoveryWindowSeconds(settings.opt("recoveryWindowSeconds"))*1000L);
        if(settings.has("speechVolume")) speechVolume=VoicePreferences.speechVolume(settings.opt("speechVolume"));
        if(player!=null) player.setSpeechVolume(speechVolume);
        if(settings.has("autoEndMinutes")) autoEndMinutes=VoicePreferences.minutes(settings.opt("autoEndMinutes"));
        if(settings.has("interruptionSensitivity")) interruptionSensitivity=VoicePreferences.sensitivity(settings.opt("interruptionSensitivity"));
        if(segmenter!=null) segmenter.setSensitivity(interruptionSensitivity);
        autoEnd=settings.optBoolean("autoEnd",autoEnd); sleepMode=settings.optBoolean("sleepMode",sleepMode);
        contextRounds=Math.max(1,Math.min(500,settings.optInt("contextRounds",contextRounds==0?50:contextRounds)));
        if (settings.optJSONObject("voiceCueSettings")!=null) cueSettings=copy(settings.optJSONObject("voiceCueSettings"));
        if (cueSettings==null) cueSettings=new JSONObject();
        if (cues!=null && (settings.has("voiceCueSettings") || settings.has("sleepMode"))) cues.stop();
    }
    private void startInternal() {
        if (started || closed || closing) return;
        started=true; startedAt=System.currentTimeMillis(); lastActivity=SystemClock.elapsedRealtime();
        try {
            validateEndpoint(); previousMode=manager.getMode();
            focus=new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(PcmPlayer.attributes())
                .setOnAudioFocusChangeListener(change->post(()->focusChanged(change))).build();
            if (manager.requestAudioFocus(focus)!=AudioManager.AUDIOFOCUS_REQUEST_GRANTED) throw new IllegalStateException("Audio focus denied");
            manager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            cues=new VoiceCues(context);
            player=new PcmPlayer(new PcmPlayer.Sink() {
                public void receipt(String type,String response,int sequence,int bytes) {
                    if(sequence>=0)bytes+=audioOffsets.getOrDefault(response+":"+sequence,0);
                    JSONObject message=json("type",type,"responseId",response);
                    if(type.equals("playback_started")) {
                        Long elapsed=playbackLatency.played(response,SystemClock.elapsedRealtime());
                        if(elapsed!=null) { put(message,"clientSpeechEndToPlaybackMs",elapsed);put(message,"clientPlaybackEvidence","device-playback-head"); }
                    }
                    if (sequence>=0) { put(message,"sequence",sequence); put(message,"playedBytes",bytes); }
                    // AudioTrack cancellation must send its final hardware progress
                    // synchronously before interruption_commit or socket close.
                    try {
                        if(sequence>=0){JSONObject previous=durable.playback();if(response.equals(previous.optString("responseId")) && sequence==previous.optInt("sequence",-1) && bytes-previous.optInt("playedBytes")<12000)return;}
                        if(sequence>=0)durable.progress(response,sequence,bytes);
                        if(type.equals("playback_complete")){JSONObject receipt=durable.complete(response);WebSocket output=socket;if(connected && output!=null)output.send(receipt.toString());}
                        else send(message);
                    }catch(RuntimeException error){post(()->fatal("recovery_storage_failure","语音播放进度无法保存；已保存的内容仍保留"));}
                    if (type.equals("playback_complete")) post(()-> { if (response.equals(activeResponse)) { activeResponse=null; for(JSONObject cached:durable.cached())handle(cached.toString(),true,-1,0); if(activeResponse==null)playCue("ready"); } });
                }
                public void gap(Map<String,Object> fields) {
                    fields.put("timestamp",System.currentTimeMillis());
                    fields.put("event","playback_gap");
                    fields.put("call",diagnosticCall);
                    CallDiagnostics.record(fields);
                    post(()->sendPlaybackGap(fields));
                }
                public void failed() { post(()->fatal("playback_failure","语音播放失败，通话已停止")); }
                public void failed(String code,RuntimeException error,Object[] stats) {
                    post(()-> { playbackDiagnostic(code,"audio",error,0,stats); fatal(code,"语音播放失败，通话已停止"); });
                }
            });
            player.setSpeechVolume(speechVolume);
            observeEnvironment();
            connect();
            control.scheduleWithFixedDelay(()-> {
                recordRoute();
                if(!closed && !connected && recovery.expired(SystemClock.elapsedRealtime()))pauseForNetwork();
                if (!closed && connected && !captureSuspended && CallIdlePolicy.expired(autoEnd,lastActivity,SystemClock.elapsedRealtime(),autoEndMinutes)) shutdown("silence");
                if (!closed && connected && searchKind!=null && !userSpeaking && candidates.isEmpty()) playCue(searchKind);
            },1,3,TimeUnit.SECONDS);
        } catch (Exception error) { fatal("startup_failure","原生语音未能启动，请检查麦克风权限和本地语音资源"); }
    }
    private void diagnostic(String event,Object... fields) {
        Object[] values=new Object[fields.length+2];values[0]="call";values[1]=diagnosticCall;System.arraycopy(fields,0,values,2,fields.length);CallDiagnostics.event(event,values);
    }
    private void focusChanged(int change) {
        diagnostic("audio_focus","focus",change);
        if(closed || closing)return;
        if(change==AudioManager.AUDIOFOCUS_LOSS){fatal("focus_loss","音频焦点已失去，语音通话已停止");return;}
        if(change==AudioManager.AUDIOFOCUS_LOSS_TRANSIENT || change==AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK){
            focusSuspended=true;if(cues!=null)cues.stop();if(player!=null)player.focusLost(true);
            stopCapture();discardCaptureTurn();userSpeaking=false;
        }else if(change==AudioManager.AUDIOFOCUS_GAIN && focusSuspended){
            focusSuspended=false;if(player!=null)player.focusLost(false);startCapture();
        }
    }
    private void discardCaptureTurn() {
        recordingUtterance=null;
        String unfinished=segmenter.clear();
        if(unfinished==null)return;
        captureTurns.discard(unfinished);abandon(unfinished);
        // stopCapture has fenced the source. All its already-posted callbacks precede
        // this drain marker; they cannot recreate the abandoned interruption.
        post(()->captureTurns.drained(unfinished));
    }
    private void recoverCapture(AudioRecord source) {
        if(closed || closing || recorder!=source || focusSuspended)return;
        if(!recovery.recoverCapture(SystemClock.elapsedRealtime())){fatal("capture_timing_exhausted","本地人声检测持续延迟，通话已停止");return;}
        stopCapture();discardCaptureTurn();userSpeaking=false;
        diagnostic("capture_restart");startCapture();
    }
    private void observeEnvironment() {
        routeCallback=new AudioDeviceCallback(){
            @Override public void onAudioDevicesAdded(AudioDeviceInfo[] devices){post(()->recordRoute());}
            @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] devices){post(()->recordRoute());}
        };
        manager.registerAudioDeviceCallback(routeCallback,null);recordRoute();
        try {
            android.net.ConnectivityManager network=(android.net.ConnectivityManager)context.getSystemService(Context.CONNECTIVITY_SERVICE);
            networkCallback=new android.net.ConnectivityManager.NetworkCallback(){
                @Override public void onAvailable(android.net.Network n){diagnostic("network","available",true);}
                @Override public void onLost(android.net.Network n){diagnostic("network","available",false);}
                @Override public void onCapabilitiesChanged(android.net.Network n,android.net.NetworkCapabilities c){
                    String transport=c.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)?"wifi":c.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR)?"cellular":c.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET)?"ethernet":"other";
                    diagnostic("network","transport",transport,"available",true);
                }
            };network.registerDefaultNetworkCallback(networkCallback);
        }catch(RuntimeException denied){diagnostic("network_monitor_unavailable","exception",denied.getClass().getSimpleName());}
    }
    private void recordRoute(){if(!closed && !closing && player!=null){int type=player.routedDeviceType();if(type!=lastRouteType){lastRouteType=type;diagnostic("audio_route","deviceType",type);}}}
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
        int generation=++connectionGeneration;
        socket=client.newWebSocket(request.build(),new WebSocketListener() {
            @Override public void onOpen(WebSocket ws,Response response) { post(()-> {
                if (closed || closing || socket!=ws) { ws.close(1000,"closed"); return; }
                connected=true; reliable=false;attached=false;playbackGapDiagnostics=false; recovery.opened(SystemClock.elapsedRealtime()); diagnostic("ws_open"); state("connected",null);
                send(json("type","session_attach","sessionId",sessionId,"diagnostics",diagnosticSnapshot(),"recoveryVersion",1,"afterEventId",durable.after(),"cancelledResponseIds",durable.cancellations(),"playback",durable.playback()));
                if(!restored){restored=true;for(JSONObject cached:durable.cached())handle(cached.toString(),true,-1,0);}
                if (closed || closing) return;
                startCapture();
                if (closed || closing) return;
                if (!greeted) { greeted=true; playCue("connected"); send(metadata("greeting")); }
            }); }
            @Override public void onMessage(WebSocket ws,String text) {
                long receivedAt=SystemClock.elapsedRealtime();
                if(closed || closing || socket!=ws)return;
                if (text.length()>8*1024*1024 || pendingMessageCount.incrementAndGet()>128 || pendingMessages.addAndGet(text.length())>12*1024*1024) {
                    ws.cancel(); post(()->{if(socket==ws)fatal("response_queue_exhausted","语音响应积压或过大，通话已停止");}); return;
                }
                post(()-> { try { if (socket==ws && !closed && !closing) handle(text,false,receivedAt,generation); } finally { pendingMessages.addAndGet(-text.length()); pendingMessageCount.decrementAndGet(); } });
            }
            @Override public void onFailure(WebSocket ws,Throwable t,Response response) { post(()->{if(socket!=ws)return;diagnostic("ws_failure","exception",t.getClass().getSimpleName(),"httpStatus",response==null?0:response.code());if(response!=null && (response.code()==401 || response.code()==403)){fatal("voice_auth_failed","通话连接授权已失效，录音已停止，请重新连接服务器");return;}disconnected(ws);}); }
            @Override public void onClosed(WebSocket ws,int code,String reason) { post(()->{if(socket!=ws)return;diagnostic("ws_closed","wsCode",code);disconnected(ws);}); }
            @Override public void onClosing(WebSocket ws,int code,String reason) { ws.close(code,null); }
        });
    }
    private void disconnected(WebSocket ws) {
        if (closed || closing || socket!=ws) return;
        connected=false; reliable=false;attached=false; socket=null;
        // The explicit call is still active: keep capture, segmentation and queued playback.
        if(cues!=null)cues.stop();
        long delay=recovery.disconnected(SystemClock.elapsedRealtime());
        if (delay<0) { pauseForNetwork();delay=10000; }
        diagnostic("reconnect_scheduled","attempt",delay/2000);
        state("connecting",null); control.schedule(this::connect,delay+ThreadLocalRandom.current().nextLong(251),TimeUnit.MILLISECONDS);
    }
    private void startCapture() {
        if (closed || closing || captureSuspended || focusSuspended || recorder!=null) return;
        try {
            if (context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED)
                throw new SecurityException("Microphone permission revoked");
            int minimum=AudioRecord.getMinBufferSize(16000,AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT);
            if (minimum<=0) throw new IllegalStateException("Unsupported microphone format");
            recorder=new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION,16000,AudioFormat.CHANNEL_IN_MONO,AudioFormat.ENCODING_PCM_16BIT,Math.max(minimum,1024*10));
            if (recorder.getState()!=AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("Microphone unavailable");
            if (AcousticEchoCanceler.isAvailable()) { aec=AcousticEchoCanceler.create(recorder.getAudioSessionId()); if (aec!=null) aec.setEnabled(true); }
            if (NoiseSuppressor.isAvailable()) { ns=NoiseSuppressor.create(recorder.getAudioSessionId()); if (ns!=null) ns.setEnabled(true); }
            SileroVad vad=new SileroVad(context);
            AudioRecord source=recorder;
            try {
                if (!captureStartGate.tryStart(()->!closed && !closing && !focusSuspended && recorder==source,source::startRecording)) {
                    vad.close(); return;
                }
            } catch (RuntimeException error) { vad.close(); throw error; }
            captureThread=new Thread(()->capture(source,vad),"sumoer-microphone"); captureThread.start();
        } catch (Exception error) { fatal("capture_start_failure","麦克风启动失败，通话已停止"); }
    }
    private void capture(AudioRecord source,SileroVad detector) {
        try (SileroVad vad=detector) {
            short[] samples=new short[512]; int offset=0; long lastLevel=0; long frameAt=System.currentTimeMillis();
            long streamClock=SystemClock.elapsedRealtime(); long frames=0;
            while (!closed && !closing && recorder==source) {
                int n=source.read(samples,offset,512-offset,AudioRecord.READ_BLOCKING);
                if (n<=0) { if (!closed && !closing && recorder==source) throw new IllegalStateException("Microphone read failed"); break; }
                offset+=n; if (offset!=512) continue; offset=0;
                long before=SystemClock.elapsedRealtime(); float probability=vad.probability(samples);
                frames++;
                long inference=SystemClock.elapsedRealtime()-before, lag=SystemClock.elapsedRealtime()-streamClock-frames*32;
                if (inference>320 || lag>320) {
                    diagnostic("capture_delayed","inferenceMs",inference,"lagMs",lag);
                    Arrays.fill(samples,(short)0);
                    post(()->recoverCapture(source));
                    return; // Never send this stale frame or reuse the recorder's buffered audio.
                }
                byte[] bytes=new byte[1024]; double energy=0;
                for (int i=0;i<512;i++) { bytes[i*2]=(byte)samples[i]; bytes[i*2+1]=(byte)(samples[i]>>8); energy+=(double)samples[i]*samples[i]/1073741824d; }
                frameAt+=32;
                if (!closed && !closing && recorder==source) segmenter.push(bytes,probability,frameAt,streamClock+frames*32);
                if (before-lastLevel>=100) { lastLevel=before; double level=Math.min(1,Math.sqrt(energy/512)*6); post(()->emit(json("event","level","level",level))); }
            }
            Arrays.fill(samples,(short)0);
        } catch (Exception error) { if (!closed && !closing && recorder==source) {
            android.util.Log.w("SumoerVoice", "Capture stopped: "+error.getClass().getSimpleName());
            diagnostic("capture_failure","exception",error.getClass().getSimpleName());
            post(()->{if(recorder==source)fatal("capture_failure","本地人声检测失败，通话已停止");});
        } }
    }
    private void speechStart(String id) {
        if (closed || closing || !captureTurns.accepts(id)) return;
        userSpeaking=true;
        recordingUtterance=id;
        cues.stop();
        pauseRecordingOutput(true);
    }
    private void pauseRecordingOutput(boolean renewedSpeech) {
        String id=recordingUtterance;
        if (id==null || !userSpeaking) return;
        if (activeResponse!=null && assistantOutputStarted) {
            Candidate c=candidates.get(id);
            if (c!=null && !c.response.equals(activeResponse)) { abandon(id); c=null; }
            if (!renewedSpeech && c!=null && c.response.equals(player.responseId())) return;
            if (c==null) { c=new Candidate(activeResponse); candidates.put(id,c); }
            if (c.response.equals(activeResponse) && !cancelled.contains(c.response)) {
                if (c.timeout!=null) { c.timeout.cancel(false); c.timeout=null; }
                c.timeoutGeneration++;
                provisionalPause.begin(c.response,id);
                player.pause(c.response);
                diagnostic("interruption_pause");
            }
        }
    }
    private void attachCandidate(JSONObject message,String id) { Candidate c=candidates.get(id); if (c!=null) put(message,"interruptionResponseId",c.response); }
    private void abandon(String id) {
        Candidate c=candidates.remove(id); if (c==null) return;
        if (c.timeout!=null) c.timeout.cancel(false);
        boolean released=provisionalPause.release(c.response,id);
        send(json("type","interruption_abandon","responseId",c.response,"utteranceId",id));
        if (released && c.response.equals(activeResponse) && !cancelled.contains(c.response) && !closed && !closing) {
            player.resume(); diagnostic("interruption_resume");
        }
    }
    private void expireCandidate(String id,int generation) {
        Candidate c=candidates.get(id); if (c==null || c.timeoutGeneration!=generation) return;
        long remaining=provisionalPause.remaining(c.response,id,SystemClock.elapsedRealtime());
        if (remaining<=0) abandon(id);
        else c.timeout=control.schedule(()->expireCandidate(id,generation),remaining,TimeUnit.MILLISECONDS);
    }
    private void playbackDiagnostic(String code,String type,Exception error,int incoming,Object[] stats) {
        Object[] fields=new Object[stats.length+8];
        fields[0]="code";fields[1]=code;fields[2]="messageType";fields[3]=type;
        fields[4]="exception";fields[5]=error.getClass().getSimpleName();fields[6]="incomingBytes";fields[7]=incoming;
        System.arraycopy(stats,0,fields,8,stats.length);diagnostic("playback_protocol_failure",fields);
    }
    private void handle(String raw,boolean replay,long receivedAt,int generation) {
        String failureCode="protocol_invalid_json", messageType="unknown";int incomingBytes=0;
        try {
            JSONObject message=new JSONObject(raw); String type=message.optString("type"), id=message.optString("responseId");
            messageType=type;failureCode="protocol_message_failure";
            if(type.equals("delivery_ack")){durable.ack(message.optString("deliveryId"));return;}
            if(type.equals("interrupted") || type.equals("interruption_result") && candidates.containsKey(message.optString("utteranceId")) && InterruptionDecision.evaluate(candidates.get(message.optString("utteranceId")).response,activeResponse,id,message.optBoolean("confirmed"),message.optString("reason"))==InterruptionDecision.Action.COMMIT)durable.cancel(id);
            if(!replay && !type.equals("session_attached") && !durable.receive(message))return;
            if (type.equals("session_attached")) {
                if (SessionAttachmentPolicy.isEnded(sessionId,message.optString("sessionId"),message.optString("status"),closed || closing))
                    fatal("session_ended","本次通话已结束，请重新发起通话");
                attached=true;reliable=message.optInt("recoveryVersion")==1;playbackGapDiagnostics=message.optBoolean("playbackGapDiagnostics");
                for(Map.Entry<String,String> pending:durable.journal.entries("out/").entrySet()){
                    if(!connected || socket==null)break;
                    if(!socket.send(pending.getValue()))break;
                    if(!reliable)durable.journal.put(pending.getKey(),null);
                }
                return;
            }
            if(durable.completed(id) && (type.equals("audio") || type.equals("response_end")))return;
            if ((cancelled.contains(id) || durable.cancelled(id)) && !type.equals("interrupted") && !type.equals("interruption_result") &&
                !(type.equals("transcript") && message.optString("role").equals("user"))) return;
            if (type.equals("interruption_result")) {
                String uid=message.optString("utteranceId"); Candidate c=candidates.get(uid);
                InterruptionDecision.Action decision=InterruptionDecision.evaluate(c==null?null:c.response,activeResponse,id,message.optBoolean("confirmed"),message.optString("reason"));
                if (decision!=InterruptionDecision.Action.IGNORE) {
                    if (decision==InterruptionDecision.Action.COMMIT) {
                        if (c.timeout!=null) c.timeout.cancel(false); provisionalPause.clear(id); candidates.remove(uid); diagnostic("interruption_confirm");
                        durable.cancel(id); playbackLatency.retire(id); player.cancel(); cancelled.add(id); activeResponse=null; assistantOutputStarted=false;
                        send(json("type","interruption_commit","responseId",id,"utteranceId",uid));
                    } else abandon(uid);
                }
            } else if (type.equals("audio")) {
                if(durable.completed(id))return;
                if (cancelled.contains(id) || (!id.equals(activeResponse) && activeResponse!=null)) return;
                failureCode="audio_invalid_format";
                if (!message.optString("format").equals("pcm_s16le") || message.optInt("sampleRate",24000)!=24000) throw new IllegalArgumentException("Unsupported output format");
                failureCode="audio_missing_response_id";
                if (id.isEmpty()) throw new IllegalArgumentException("Missing response ID");
                activeResponse=id; assistantOutputStarted=true; searchKind=null; cues.stop();
                failureCode="audio_invalid_base64";
                byte[] pcm=Base64.decode(message.getString("audio"),Base64.DEFAULT);incomingBytes=pcm.length;
                failureCode="audio_state_failure";
                pauseRecordingOutput(false);
                int sequence=message.optInt("sequence",-1);
                if(!enqueuedAudio.add(id+":"+sequence))return;
                JSONObject checkpoint=durable.playback();
                if(replay && id.equals(checkpoint.optString("responseId"))){
                    if(sequence<checkpoint.optInt("sequence",-1))return;
                    if(sequence==checkpoint.optInt("sequence",-1)){int offset=Math.min(pcm.length,checkpoint.optInt("playedBytes"));audioOffsets.put(id+":"+sequence,offset);pcm=Arrays.copyOfRange(pcm,offset,pcm.length);if(pcm.length==0)return;}
                }
                if(replay || message.optBoolean("replayed"))player.enqueue(id,sequence,pcm);
                else {
                    String epoch=message.optString("serverAudioEpoch","");
                    player.enqueue(id,sequence,pcm,message.optInt("segmentSequence",-1),receivedAt,
                        message.optLong("serverAudioReadyMs",-1),message.optLong("serverAudioSentMs",-1),
                        message.optLong("serverSynthesisWaitMs",-1),epoch.isEmpty()?null:epoch,generation);
                }
                return;
            } else if (type.equals("status")) {
                if (cancelled.contains(id)) return;
                String stage=message.optString("stage");
                if (!id.isEmpty() && (message.optString("state").equals("thinking") || message.optString("state").equals("speaking"))) {
                    if (!id.equals(activeResponse)) assistantOutputStarted=false;
                    activeResponse=id;
                    if (message.optString("state").equals("speaking")) assistantOutputStarted=true;
                    if (assistantOutputStarted) pauseRecordingOutput(false);
                }
                if (stage.equals("search_quick") || stage.equals("search_read") || stage.equals("search_deep")) {
                    searchOperation=message.optString("searchOperationId"); searchKind=(stage.equals("search_read") || stage.equals("search_deep"))?"search-deep":"search-quick"; if (!userSpeaking) playCue(searchKind);
                } else if (searchKind!=null && ((stage.equals("search_complete") && message.optString("searchOperationId").equals(searchOperation)) || message.optString("state").equals("listening"))) { searchKind=null; cues.stop(); }
            } else if (type.equals("response_end")) { if (!cancelled.contains(id)) player.end(id); }
            else if (type.equals("interrupted")) { durable.cancel(id); playbackLatency.retire(id); if (id.equals(activeResponse)) { searchKind=null; cues.stop(); player.cancel(); activeResponse=null; clearCandidates(); } cancelled.add(id); }
            else if (type.equals("error") && !id.isEmpty() && id.equals(activeResponse)) {
                // Fence failed output before clearing its candidates; abandon must not resume its tail.
                durable.cancel(id); playbackLatency.retire(id); player.cancel(); cancelled.add(id); activeResponse=null; assistantOutputStarted=false;
                provisionalPause.clear(id);
                for (String uid:new ArrayList<>(candidates.keySet())) {
                    Candidate c=candidates.get(uid);
                    if (c!=null && id.equals(c.response)) { if(c.timeout!=null)c.timeout.cancel(false); candidates.remove(uid); }
                }
                searchKind=null; cues.stop();
            }
            else if (type.equals("transcript") && message.optString("role").equals("user") && message.optBoolean("final")) {
                lastActivity=SystemClock.elapsedRealtime();
                if(!cancelled.contains(id))playbackLatency.bind(message.optString("utteranceId"),id);
            }
            else if (type.equals("transcript") && message.optString("role").equals("assistant") && !message.optString("text").isEmpty()) assistantOutputStarted=true;
            if (cancelled.size()>256) { fatal("response_limit","通话响应数量已达保护上限，请重新连接"); return; }
            emit(json("event","message","message",message));
        } catch (Exception error) {
            if(error instanceof PcmPlayer.Failure)failureCode=((PcmPlayer.Failure)error).code;
            Object[] stats=new Object[0];
            if(player!=null)try{stats=player.diagnostics();}catch(RuntimeException unavailable) { /* Preserve original failure. */ }
            playbackDiagnostic(failureCode,messageType,error,incomingBytes,stats);
            fatal(failureCode,"语音协议或播放数据异常，通话已停止");
        }
    }
    private void playCue(String kind) { if (cues==null || closed || closing || focusSuspended) return; try { cues.play(kind,cueSettings,sleepMode); } catch (Exception e) { emit(json("event","message","message",json("type","error","message","提示音资源未能播放","code","cue_unavailable"))); } }
    private JSONArray diagnosticSnapshot() {
        JSONArray events=new JSONArray();
        for(String line:CallDiagnostics.recent())try{events.put(new JSONObject(line));}catch(Exception ignored){}
        return events;
    }
    private void sendPlaybackGap(Map<String,Object> fields) {
        WebSocket output=socket;
        if(!playbackGapDiagnostics || !attached || !connected || closed || closing || output==null || output.queueSize()>4*1024*1024)return;
        try {
            JSONObject event=new JSONObject(CallEventJournal.encode(fields));
            output.send(json("type","call_diagnostics","diagnostics",new JSONArray().put(event)).toString());
        } catch(Exception ignored) { /* The journal can relay the event on the next attach. */ }
    }
    private JSONObject metadata(String type) { return json("type",type,"sessionId",sessionId,"provider","deepseek","sleepMode",sleepMode,"contextRounds",contextRounds); }
    private synchronized void send(JSONObject message) {
        try {
            boolean attach=message.optString("type").equals("session_attach");
            JSONObject saved=attach?message:durable.stage(message);
            WebSocket output=socket;
            if(!connected || output==null || closed || !attach && !attached)return;
            if(output.queueSize()>4*1024*1024 || !output.send(saved.toString())){output.cancel();post(()->disconnected(output));}
            else if(!attach && !reliable)durable.ack(saved.optString("deliveryId"));
        }catch(RuntimeException error){post(()->fatal("recovery_storage_failure","语音本地恢复记录无法保存或缓存已满，录音已停止；已保存的内容仍保留"));}
    }
    private void state(String value,String reason) { state=value; JSONObject event=json("event","state","state",value,"sessionId",sessionId,"startedAt",startedAt,"captureSuspended",captureSuspended); if (reason!=null) put(event,"reason",reason); emit(event); }
    private void emit(JSONObject event) { try { listener.onEvent(event); } catch (RuntimeException ignored) { /* UI observer must not own the audio lifetime. */ } }
    private void fatal(String code,String message) { if (closed || closing) return; diagnosticReason=code; emit(json("event","message","message",json("type","error","message",message))); shutdown("fault"); }
    private void pauseForNetwork(){if(captureSuspended||closed||closing)return;captureSuspended=true;stopCapture();segmenter.suspend();try{durable.journal.put("captureSuspended","true");}catch(RuntimeException error){fatal("recovery_storage_failure","录音已暂停，语音恢复状态保存失败；已有内容仍保留");return;}emit(json("event","message","message",json("type","status","state","connecting","captureSuspended",true,"text","录音已暂停，已保存的话语会自动补传")));state(state,null);}
    private void clearCandidates() { provisionalPause.reset(); for (Candidate c:candidates.values()) { if (c.timeout!=null) c.timeout.cancel(false); } candidates.clear(); }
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
        playbackLatency.clear();
        closing=true;
        recovery.close();
        if("silence".equals(reason))diagnosticReason="silence";
        diagnostic("call_end","code",diagnosticReason);
        CallDiagnostics.export();
        captureStartGate.close(()-> { AudioRecord source=recorder; if (source!=null) safely(source::stop); });
        // Receipt collection is synchronous; queued receipt callbacks below are
        // allowed to drain before the socket is closed.
        if (player!=null) safely(player::cancel);
        try{if(!reason.equals("fault")){durable.end();send(json("type","session_end","sessionId",sessionId));}}catch(RuntimeException error){emit(json("event","message","message",json("type","error","message","通话结束标记无法保存；麦克风仍会关闭")));}
        closed=true; connected=false;
        try {
            safely(this::stopCapture); safely(segmenter::clear); safely(this::clearCandidates);
            if (cues!=null) safely(cues::close); if (player!=null) safely(player::close);
            WebSocket oldSocket=socket; socket=null;
            if (oldSocket!=null) safely(()-> { if (!oldSocket.close(1000,"call ended")) oldSocket.cancel(); });
            safely(()->client.dispatcher().executorService().shutdown()); safely(()->client.connectionPool().evictAll());
            if(routeCallback!=null)safely(()->manager.unregisterAudioDeviceCallback(routeCallback));
            if(networkCallback!=null)safely(()->((android.net.ConnectivityManager)context.getSystemService(Context.CONNECTIVITY_SERVICE)).unregisterNetworkCallback(networkCallback));
            if (focus!=null) { safely(()->manager.abandonAudioFocusRequest(focus)); safely(()->manager.setMode(previousMode)); }
        } finally {
            try { state("closed",reason); } finally { control.shutdownNow(); }
        }
    }
    @Override public void close() {
        if (closed || closing) return;
        playbackLatency.clear();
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
