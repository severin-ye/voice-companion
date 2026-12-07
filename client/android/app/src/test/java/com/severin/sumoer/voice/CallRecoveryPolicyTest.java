package com.severin.sumoer.voice;
import org.junit.Test;
import static org.junit.Assert.*;
public class CallRecoveryPolicyTest {
 @Test public void transientFocusDoesNotEndAndGainDoesNotClearInterruption() {
  PlaybackPausePolicy p=new PlaybackPausePolicy(); p.interrupt(true);p.focusLost(true);p.focusLost(false);assertTrue(p.paused());p.interrupt(false);assertFalse(p.paused());p.close();p.focusLost(false);p.interrupt(false);assertTrue(p.paused());
 }
 @Test public void stableConnectionsResetButImmediateOpenCloseCannotEvadeBudget() {
  CallRecoveryPolicy p=new CallRecoveryPolicy();p.opened(0);assertEquals(1000,p.disconnected(10));p.opened(2010);assertEquals(2000,p.disconnected(2020));p.opened(6020);assertEquals(4000,p.disconnected(6030));assertEquals(-1,p.disconnected(120010));
  p=new CallRecoveryPolicy();p.opened(0);assertEquals(1000,p.disconnected(10));p.opened(2010);assertEquals(1000,p.disconnected(32010));
 }
 @Test public void isolatedLagRecoversAndPersistentLagIsBounded() {
  CallRecoveryPolicy p=new CallRecoveryPolicy();assertTrue(p.recoverCapture(0));assertTrue(p.recoverCapture(1000));assertTrue(p.recoverCapture(2000));assertFalse(p.recoverCapture(3000));assertTrue(p.recoverCapture(33000));p.close();assertFalse(p.recoverCapture(99000));assertEquals(-1,p.disconnected(99000));
 }
}
