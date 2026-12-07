package com.severin.sumoer.voice;

/** Wire decision: only a matching server ASR speech result can commit cancellation. */
final class InterruptionDecision {
    enum Action { IGNORE, COMMIT, ABANDON }
    static Action evaluate(String expectedResponse, String response, boolean confirmed, String reason) {
        if (expectedResponse==null || !expectedResponse.equals(response)) return Action.IGNORE;
        return confirmed && "speech".equals(reason) ? Action.COMMIT : Action.ABANDON;
    }
}
