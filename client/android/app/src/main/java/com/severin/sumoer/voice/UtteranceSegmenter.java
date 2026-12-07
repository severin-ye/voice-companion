package com.severin.sumoer.voice;

import java.io.ByteArrayOutputStream;
import java.util.ArrayDeque;
import java.util.Arrays;

/** Sample-clock segmentation. Contains no Android dependencies and never writes audio to disk. */
public final class UtteranceSegmenter {
    public interface Sink {
        void onStart(String id);
        void onSegment(String id, byte[] pcm, boolean append, long endedAt);
        void onFinalize(String id, long endedAt);
        default void onLastVoice(String id, long monotonicMs) {}
    }
    // Six 32ms frames; the first packet keeps the complete onset prefix.
    private static final int PREFIX_BYTES = 16000, SEGMENT_BYTES = 6 * 1024;
    private final Sink sink;
    private final String sessionId;
    private final ArrayDeque<byte[]> prefix = new ArrayDeque<>();
    private final ByteArrayOutputStream audio = new ByteArrayOutputStream();
    private String id;
    private long sequence, lastVoice, onsetAt, finalizeAt, endedAt, logicalStart;
    private long lastVoiceMonotonic=-1;
    private int onset, prefixBytes;
    private boolean speaking, appended, grace;
    public UtteranceSegmenter(String sessionId, Sink sink) { this(sessionId,sink,0); }
    public UtteranceSegmenter(String sessionId,Sink sink,long initialSequence){this.sessionId=sessionId;this.sink=sink;this.sequence=initialSequence;}
    private String requestedSensitivity="sensitive", activeSensitivity="sensitive";
    public synchronized void setSensitivity(Object value) { requestedSensitivity=VoicePreferences.sensitivity(value); }
    public synchronized void push(byte[] pcm, float probability, long now) {
        push(pcm,probability,now,-1);
    }
    public synchronized void push(byte[] pcm, float probability, long now, long monotonicMs) {
        if (pcm.length != 1024) throw new IllegalArgumentException("Expected 512 PCM16 samples");
        if (id==null && onset==0) activeSensitivity=requestedSensitivity;
        float threshold=activeSensitivity.equals("balanced")?.7f:activeSensitivity.equals("noiseResistant")?.8f:.6f;
        int frames=activeSensitivity.equals("balanced")?9:activeSensitivity.equals("noiseResistant")?13:6;
        boolean voice = Float.isFinite(probability) && probability >= threshold;
        if (!speaking) {
            if (voice) { if (onset++ == 0) onsetAt = now; }
            else { onset = 0; onsetAt = 0; }
            if (onset >= frames && now - onsetAt >= (frames-1)*32L) {
                speaking = true; lastVoice = now; finalizeAt = 0; grace = false;
                if (id == null) { id = sessionId + ":" + (++sequence); logicalStart = now; }
                sink.onStart(id);
                while (!prefix.isEmpty()) { byte[] frame=prefix.removeFirst(); audio.write(frame,0,frame.length); }
                prefixBytes=0;
            } else {
                prefix.addLast(pcm.clone());
                prefixBytes+=pcm.length;
                while (prefixBytes>PREFIX_BYTES) {
                    byte[] first=prefix.removeFirst(); int drop=Math.min(first.length,prefixBytes-PREFIX_BYTES);
                    prefixBytes-=drop;
                    if (drop<first.length) prefix.addFirst(Arrays.copyOfRange(first,drop,first.length));
                }
                tick(now);
                return;
            }
        }
        audio.write(pcm,0,pcm.length);
        if (voice) { lastVoice = now; lastVoiceMonotonic=monotonicMs; }
        endedAt = now;
        if (audio.size() >= SEGMENT_BYTES) emitSegment();
        // Bound a logical upload as well as each in-memory segment; continuous speech
        // starts a fresh turn without discarding the next frame or waiting for silence.
        if (now - logicalStart >= 120000) {
            emitSegment(); finish(); speaking = false; onset = 0; return;
        }
        if (now - lastVoice >= 700) {
            emitSegment(); speaking = false; onset = 0; onsetAt = 0;
            finalizeAt = now + 500; grace = false;
        }
    }
    public synchronized void tick(long now) {
        if (id == null || speaking || finalizeAt == 0 || now < finalizeAt) return;
        if (onset > 0 && !grace) { grace = true; finalizeAt = now + (activeSensitivity.equals("noiseResistant")?416:activeSensitivity.equals("balanced")?288:192); return; }
        finish();
    }
    private void emitSegment() {
        if (audio.size() == 0) return;
        sink.onLastVoice(id,lastVoiceMonotonic);
        sink.onSegment(id, audio.toByteArray(), appended, Math.max(1, endedAt));
        audio.reset(); appended = true;
    }
    private void finish() {
        if (id != null && appended) sink.onFinalize(id, Math.max(1, endedAt));
        id = null; appended = false; finalizeAt = 0; grace = false;
    }
    public synchronized void suspend(){if(id!=null){emitSegment();finish();}clear();}
    public synchronized String clear() {
        String unfinished=id;
        prefix.clear(); prefixBytes=0; audio.reset(); id = null; onset = 0; speaking = false;
        appended = false; finalizeAt = 0; grace = false; onsetAt = 0;
        return unfinished;
    }
}
