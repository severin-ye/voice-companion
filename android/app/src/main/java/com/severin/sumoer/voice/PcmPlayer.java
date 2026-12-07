package com.severin.sumoer.voice;

import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.os.SystemClock;
import java.util.ArrayDeque;

/** Receipts come from AudioTrack's hardware playback head, never from write/enqueue. */
final class PcmPlayer implements AutoCloseable {
    interface Sink { void receipt(String type, String response, int sequence, int bytes); void failed(); }
    private static final int MAX_BYTES = 24000 * 2 * 90;
    private static final class Chunk {
        final String id; final int sequence; final byte[] bytes;
        long firstFrame = -1; int written, reported;
        Chunk(String id, int sequence, byte[] bytes) { this.id=id; this.sequence=sequence; this.bytes=bytes; }
    }
    private final ArrayDeque<Chunk> chunks = new ArrayDeque<>();
    private final Sink sink;
    private final AudioTrack track;
    private final Thread worker;
    private boolean closed, paused, started, ended;
    private String response;
    private long writtenFrames;
    private int buffered;
    PcmPlayer(Sink sink) {
        this.sink = sink;
        track = new AudioTrack.Builder().setAudioAttributes(attributes())
            .setAudioFormat(new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(24000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setBufferSizeInBytes(Math.max(4800, AudioTrack.getMinBufferSize(24000,AudioFormat.CHANNEL_OUT_MONO,AudioFormat.ENCODING_PCM_16BIT)))
            .setTransferMode(AudioTrack.MODE_STREAM).build();
        if (track.getState() != AudioTrack.STATE_INITIALIZED) throw new IllegalStateException("Audio output unavailable");
        track.play(); worker = new Thread(this::run,"sumoer-pcm"); worker.start();
    }
    static AudioAttributes attributes() { return new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build(); }
    synchronized void enqueue(String id, int sequence, byte[] bytes) {
        if (closed || bytes.length == 0) return;
        if ((bytes.length & 1) != 0 || bytes.length + buffered > MAX_BYTES) throw new IllegalStateException("Audio output queue exceeded");
        if (!id.equals(response)) { cancel(); response=id; }
        chunks.add(new Chunk(id,sequence,bytes)); buffered += bytes.length; notifyAll();
    }
    synchronized void end(String id) { if (response == null) response=id; if (id.equals(response)) ended=true; }
    synchronized void pause(String id) {
        if (closed) return;
        if (response!=null && !response.equals(id)) cancel();
        if (response==null) response=id;
        track.pause(); paused=true; report();
    }
    synchronized void resume() { if (!closed) { paused=false; track.play(); notifyAll(); } }
    synchronized boolean active() { return response != null && (started || !chunks.isEmpty()); }
    synchronized String responseId() { return response; }
    synchronized void cancel() {
        if (closed) return;
        track.pause(); report(); track.flush(); chunks.clear(); buffered=0;
        writtenFrames=0; started=false; ended=false; response=null; paused=false; track.play();
    }
    private long head() { return Integer.toUnsignedLong(track.getPlaybackHeadPosition()); }
    private void report() {
        long played = head();
        while (!chunks.isEmpty()) {
            Chunk chunk=chunks.peek();
            int actual=chunk.firstFrame < 0 ? 0 : (int)Math.max(0, Math.min(chunk.written, (played-chunk.firstFrame)*2));
            if (actual > 0 && !started) { started=true; sink.receipt("playback_started",chunk.id,-1,0); }
            if (actual > chunk.reported) {
                chunk.reported=actual;
                if (chunk.sequence >= 0) sink.receipt("playback_progress",chunk.id,chunk.sequence,actual);
            }
            if (actual < chunk.bytes.length) break;
            chunks.remove(); buffered-=chunk.bytes.length;
        }
        if (ended && chunks.isEmpty() && response != null) {
            String id=response; response=null; ended=false; started=false;
            sink.receipt("playback_complete",id,-1,0);
        }
    }
    private void run() {
        try {
            while (true) {
                synchronized (this) {
                    if (closed) return;
                    report();
                    if (!paused) {
                        for (Chunk chunk : chunks) {
                            if (chunk.written == chunk.bytes.length) continue;
                            if (chunk.firstFrame < 0) chunk.firstFrame=writtenFrames;
                            int count=track.write(chunk.bytes,chunk.written,Math.min(4096,chunk.bytes.length-chunk.written),AudioTrack.WRITE_NON_BLOCKING);
                            if (count < 0) throw new IllegalStateException("Audio output failed");
                            chunk.written+=count; writtenFrames+=count/2; break;
                        }
                    }
                }
                SystemClock.sleep(20);
            }
        } catch (RuntimeException error) { sink.failed(); }
    }
    @Override public void close() {
        synchronized (this) {
            if (closed) return;
            try { cancel(); } catch (RuntimeException ignored) {}
            closed=true;
            try { track.pause(); } catch (RuntimeException ignored) {}
        }
        if (Thread.currentThread()!=worker) try { worker.join(1000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        synchronized(this) { try { track.release(); } catch (RuntimeException ignored) {} finally { chunks.clear(); buffered=0; } }
    }
}
