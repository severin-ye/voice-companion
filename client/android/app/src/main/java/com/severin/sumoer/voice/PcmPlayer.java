package com.severin.sumoer.voice;

import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.os.SystemClock;
import java.util.ArrayDeque;
import java.util.LinkedHashMap;
import java.util.Map;

/** Receipts come from AudioTrack's hardware playback head, never from write/enqueue. */
final class PcmPlayer implements AutoCloseable {
    interface Sink { void receipt(String type, String response, int sequence, int bytes); void failed(); default void failed(String code,RuntimeException error,Object[] stats) { failed(); } default void gap(Map<String,Object> fields) {} }
    static final class Failure extends IllegalStateException {
        final String code;
        Failure(String code) { super(code); this.code=code; }
    }
    private static final int MAX_BYTES = 24000 * 2 * 90;
    private static final int GAP_THRESHOLD_MS = 100;
    private static final class AudioTiming {
        final int sequence, segment, generation;
        final long duration, received, ready, sent, synthesisWait;
        final String epoch;
        AudioTiming(int sequence,int segment,int bytes,long received,long ready,long sent,long synthesisWait,String epoch,int generation) {
            this.sequence=sequence;this.segment=segment;duration=bytes/48L;
            this.received=received;this.ready=ready;this.sent=sent;this.synthesisWait=synthesisWait;this.epoch=epoch;
            this.generation=generation;
        }
    }
    private static final class Chunk {
        final String id; final int sequence; final byte[] bytes;
        final AudioTiming timing;
        long firstFrame = -1; int written, reported;
        Chunk(String id, int sequence, byte[] bytes, AudioTiming timing) { this.id=id; this.sequence=sequence; this.bytes=bytes; this.timing=timing; }
    }
    private final ArrayDeque<Chunk> chunks = new ArrayDeque<>();
    private final Sink sink;
    interface AudioOutput {
        int write(byte[] data,int offset,int length);
        long head(); void pause(); void play(); void flush(); void release(); int deviceType();
    }
    private static final class TrackOutput implements AudioOutput {
        private final AudioTrack track;
        TrackOutput() {
            track = new AudioTrack.Builder().setAudioAttributes(attributes())
                .setAudioFormat(new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(24000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(Math.max(4800, AudioTrack.getMinBufferSize(24000,AudioFormat.CHANNEL_OUT_MONO,AudioFormat.ENCODING_PCM_16BIT)))
                .setTransferMode(AudioTrack.MODE_STREAM).build();
            if (track.getState()!=AudioTrack.STATE_INITIALIZED) { track.release(); throw new IllegalStateException("Audio output unavailable"); }
        }
        public int write(byte[] b,int o,int n){return track.write(b,o,n,AudioTrack.WRITE_NON_BLOCKING);}
        public long head(){return Integer.toUnsignedLong(track.getPlaybackHeadPosition());}
        public void pause(){track.pause();} public void play(){track.play();}
        public void flush(){track.flush();} public void release(){track.release();}
        public int deviceType(){android.media.AudioDeviceInfo d=track.getRoutedDevice();return d==null?0:d.getType();}
    }
    private final AudioOutput track;
    private final Thread worker;
    private boolean closed, paused, started, ended, focusSuspended;
    private final PlaybackPausePolicy pauses = new PlaybackPausePolicy();
    private String response;
    private long writtenFrames;
    private AudioTiming previousAudio;
    private long lastProgressAt, gapStartedAt=-1, lastStillAt;
    private String gapCode;
    private int buffered;
    private double speechVolume=1;
    private final byte[] gainScratch=new byte[4096];
    PcmPlayer(Sink sink) { this(sink,new TrackOutput(),true); }
    PcmPlayer(Sink sink,AudioOutput output,boolean startWorker) {
        this.sink=sink;track=output;track.play();
        worker=startWorker?new Thread(this::run,"sumoer-pcm"):null;
        if(worker!=null)worker.start();
    }
    static AudioAttributes attributes() { return new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build(); }
    synchronized void setSpeechVolume(double gain) { speechVolume=VoicePreferences.speechVolume(gain); }
    synchronized void enqueue(String id, int sequence, byte[] bytes) {
        enqueue(id,sequence,bytes,null);
    }
    synchronized void enqueue(String id,int sequence,byte[] bytes,int segment,long received,long ready,long sent,long synthesisWait,String epoch,int generation) {
        AudioTiming timing=sequence>=0 && received>=0 ? new AudioTiming(sequence,segment,bytes.length,received,ready,sent,synthesisWait,epoch,generation) : null;
        enqueue(id,sequence,bytes,timing);
    }
    private void enqueue(String id,int sequence,byte[] bytes,AudioTiming timing) {
        if (closed || bytes.length == 0 || focusSuspended) return;
        if ((bytes.length & 1) != 0) throw new Failure("pcm_alignment");
        if (!id.equals(response)) { cancel(); response=id; }
        if (bytes.length > MAX_BYTES-buffered) throw new Failure("pcm_queue_overflow");
        chunks.add(new Chunk(id,sequence,bytes,timing)); buffered += bytes.length; notifyAll();
    }
    synchronized void end(String id) { if (response == null) response=id; if (id.equals(response)) ended=true; }
    synchronized void pause(String id) {
        if (closed) return;
        if (response!=null && !response.equals(id)) cancel();
        if (response==null) response=id;
        pauses.interrupt(true); applyPause(); report();
    }
    synchronized void resume() { if (!closed) { pauses.interrupt(false); applyPause(); } }
    synchronized void focusLost(boolean lost) { if (!closed) {
        focusSuspended=lost;pauses.focusLost(lost);applyPause();
        if(lost){report();track.flush();chunks.clear();buffered=0;writtenFrames=0;started=false;}
    } }
    synchronized int routedDeviceType(){return track.deviceType();}
    private void applyPause() { resetGap(); paused=pauses.paused(); if(paused)track.pause();else track.play();notifyAll(); }
    synchronized boolean active() { return response != null && (started || !chunks.isEmpty()); }
    synchronized String responseId() { return response; }
    synchronized void cancel() {
        if (closed) return;
        track.pause(); report(); track.flush(); chunks.clear(); buffered=0;
        writtenFrames=0; started=false; ended=false; response=null; pauses.interrupt(false); applyPause();
    }
    private long head() { return track.head(); }
    private void resetGap() {
        previousAudio=null;
        gapStartedAt=-1;
    }
    private void finishGap(Chunk resumed,long now) {
        AudioTiming prior=previousAudio, next=resumed.timing;
        if(gapStartedAt>=0 && lastStillAt-gapStartedAt>=GAP_THRESHOLD_MS && prior!=null && next!=null) {
            Map<String,Object> fields=new LinkedHashMap<>();
            fields.put("responseId",resumed.id);
            fields.put("code",gapCode);
            fields.put("gapStartedMonotonic",gapStartedAt);
            fields.put("monotonic",now);
            fields.put("durationMs",now-gapStartedAt);
            fields.put("previousSequence",prior.sequence);
            fields.put("sequence",next.sequence);
            fields.put("previousChunkMs",prior.duration);
            if(prior.segment>=0)fields.put("previousSegmentSequence",prior.segment);
            if(next.segment>=0)fields.put("segmentSequence",next.segment);
            fields.put("clientReceiveAfterGapMs",next.received-gapStartedAt);
            if(next.generation==prior.generation && (long)next.sequence==prior.sequence+1L && next.received>=prior.received) {
                fields.put("clientReceiveGapMs",next.received-prior.received);
                if(next.epoch!=null && next.epoch.equals(prior.epoch)
                    && prior.ready>=0 && prior.sent>=prior.ready && next.ready>=prior.ready
                    && next.sent>=next.ready && next.sent>=prior.sent) {
                    fields.put("serverReadyGapMs",next.ready-prior.ready);
                    fields.put("serverSendGapMs",next.sent-prior.sent);
                    fields.put("senderWaitMs",next.sent-next.ready);
                    if(next.synthesisWait>=0)fields.put("serverSynthesisWaitMs",next.synthesisWait);
                }
            }
            sink.gap(fields);
        }
        gapStartedAt=-1;
    }
    private void report() { report(head(),-1); }
    private void report(long played,long now) {
        boolean progressed=false;
        while (!chunks.isEmpty()) {
            Chunk chunk=chunks.peek();
            int actual=chunk.firstFrame < 0 ? 0 : (int)Math.max(0, Math.min(chunk.written, (played-chunk.firstFrame)*2));
            if (actual > 0 && !started) { started=true; sink.receipt("playback_started",chunk.id,-1,0); }
            if (actual > chunk.reported) {
                if(now>=0) {
                    if(!progressed)finishGap(chunk,now);
                    previousAudio=chunk.timing;
                    lastProgressAt=now;
                    progressed=true;
                }
                chunk.reported=actual;
                if (chunk.sequence >= 0) sink.receipt("playback_progress",chunk.id,chunk.sequence,actual);
            }
            if (actual < chunk.bytes.length) break;
            chunks.remove(); buffered-=chunk.bytes.length;
        }
        if (ended && chunks.isEmpty() && response != null) {
            String id=response; response=null; ended=false; started=false;
            resetGap();
            sink.receipt("playback_complete",id,-1,0);
        } else if(now>=0 && previousAudio!=null) {
            if(gapStartedAt<0) {
                if(played==writtenFrames) {
                    gapStartedAt=now;
                    gapCode="buffer_empty";
                } else if(!progressed) {
                    gapStartedAt=lastProgressAt;
                    gapCode="playback_head_stalled";
                }
            }
            lastStillAt=now;
        }
    }
    synchronized Object[] diagnostics() {
        long playbackFrames=-1;
        try { playbackFrames=head(); } catch(RuntimeException unavailable) { /* Other counters remain useful. */ }
        return new Object[]{"bufferedBytes",buffered,"chunkCount",chunks.size(),"writtenFrames",writtenFrames,
            "playbackFrames",playbackFrames,"paused",paused,"focusSuspended",focusSuspended,"closed",closed};
    }
    synchronized void pump() { pump(worker==null ? -1 : SystemClock.elapsedRealtime()); }
    synchronized void pump(long now) {
        if (closed) return;
        report(head(),paused ? -1 : now);
        if (paused) return;
        // Bound each lock acquisition, but do not impose a packet-count-dependent bitrate.
        int budget=16384, calls=0;
        for (Chunk chunk:chunks) {
            while (chunk.written<chunk.bytes.length && budget>0 && calls<64) {
                int requested=Math.min(budget,Math.min(4096,chunk.bytes.length-chunk.written));
                // Recompute from the original source for every partial-write retry.
                // Gain is applied here so previously queued chunks use the current setting.
                byte[] data=chunk.bytes;int offset=chunk.written;
                if(speechVolume!=1){SpeechGain.apply(data,offset,requested,gainScratch,speechVolume);data=gainScratch;offset=0;}
                int count=track.write(data,offset,requested);calls++;
                if (count<0) throw new Failure("audio_write_failed");
                if (count>requested || (count&1)!=0) throw new Failure("audio_write_invalid_count");
                if (count==0) return; // Nonblocking backpressure: retry on the next tick.
                if (now==gapStartedAt && "buffer_empty".equals(gapCode)) gapCode="playback_head_stalled";
                if (chunk.firstFrame<0) chunk.firstFrame=writtenFrames;
                chunk.written+=count;writtenFrames+=count/2;budget-=count;
            }
            if (budget==0 || calls==64) break;
        }
    }
    private void run() {
        try {
            while (true) {
                synchronized (this) {
                    if (closed) return;
                    pump();
                }
                SystemClock.sleep(20);
            }
        } catch (RuntimeException error) {
            Object[] stats;
            synchronized(this) {
                if(closed)return;
                try { stats=diagnostics(); } catch(RuntimeException unavailable) { stats=new Object[0]; }
            }
            sink.failed(error instanceof Failure?((Failure)error).code:"audio_state_failure",error,stats);
        }
    }
    @Override public void close() {
        synchronized (this) {
            if (closed) return;
            try { cancel(); } catch (RuntimeException ignored) {}
            closed=true;
            pauses.close();
            try { track.pause(); } catch (RuntimeException ignored) {}
        }
        if (worker!=null && Thread.currentThread()!=worker) try { worker.join(1000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        synchronized(this) { try { track.release(); } catch (RuntimeException ignored) {} finally { chunks.clear(); buffered=0; } }
    }
}
