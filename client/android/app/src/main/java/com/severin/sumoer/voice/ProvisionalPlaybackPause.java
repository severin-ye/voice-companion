package com.severin.sumoer.voice;

import java.util.HashMap;
import java.util.Map;

/** Holds playback while recording; only finalized candidates have an ASR deadline.
 * Capture itself is bounded by UtteranceSegmenter's 120s turn limit and capture cleanup.
 * All calls belong to VoiceEngine's control executor.
 */
final class ProvisionalPlaybackPause {
    static final long RECOGNITION_TIMEOUT_MS = 10000;
    private String response;
    private final Map<String,Long> candidates = new HashMap<>();

    void begin(String responseId, String utteranceId) {
        if (!responseId.equals(response)) { response=responseId; candidates.clear(); }
        candidates.put(utteranceId, Long.MAX_VALUE);
    }
    long finalized(String responseId, String utteranceId, long now) {
        if (!responseId.equals(response) || !candidates.containsKey(utteranceId)) return -1;
        candidates.put(utteranceId, now + RECOGNITION_TIMEOUT_MS);
        return RECOGNITION_TIMEOUT_MS;
    }
    long remaining(String responseId, String utteranceId, long now) {
        Long deadline=responseId.equals(response) ? candidates.get(utteranceId) : null;
        if (deadline==null || deadline==Long.MAX_VALUE) return -1;
        return Math.max(0,deadline-now);
    }
    boolean release(String responseId, String utteranceId) {
        if (!responseId.equals(response) || candidates.remove(utteranceId)==null || !candidates.isEmpty()) return false;
        response=null;
        return true;
    }
    void reset() { response=null; candidates.clear(); }
    boolean clear(String responseId) {
        if (!responseId.equals(response)) return false;
        reset(); return true;
    }
}
