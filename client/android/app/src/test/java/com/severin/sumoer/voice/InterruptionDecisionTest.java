package com.severin.sumoer.voice;

import org.junit.Test;
import static org.junit.Assert.*;

public class InterruptionDecisionTest {
    @Test public void onlyMatchingAsrSpeechCommits() {
        assertEquals(InterruptionDecision.Action.COMMIT,InterruptionDecision.evaluate("response-1","response-1",true,"speech"));
    }
    @Test public void noiseRecognitionFailureAndContradictoryPayloadsAbandon() {
        assertEquals(InterruptionDecision.Action.ABANDON,InterruptionDecision.evaluate("r","r",false,"no_speech"));
        assertEquals(InterruptionDecision.Action.ABANDON,InterruptionDecision.evaluate("r","r",false,"recognition_failed"));
        assertEquals(InterruptionDecision.Action.ABANDON,InterruptionDecision.evaluate("r","r",true,"no_speech"));
        assertEquals(InterruptionDecision.Action.ABANDON,InterruptionDecision.evaluate("r","r",false,"speech"));
    }
    @Test public void completedCandidateCannotCancelDifferentCurrentResponse() {
        assertEquals(InterruptionDecision.Action.ABANDON,InterruptionDecision.evaluate("old","new","old",true,"speech"));
        assertEquals(InterruptionDecision.Action.ABANDON,InterruptionDecision.evaluate("old",null,"old",true,"speech"));
        assertEquals(InterruptionDecision.Action.COMMIT,InterruptionDecision.evaluate("old","old","old",true,"speech"));
    }
    @Test public void lateAndUnsolicitedConfirmationsCannotCancelNewOutput() {
        assertEquals(InterruptionDecision.Action.IGNORE,InterruptionDecision.evaluate("new-response","old-response",true,"speech"));
        assertEquals(InterruptionDecision.Action.IGNORE,InterruptionDecision.evaluate(null,"old-response",true,"speech"));
    }
}
