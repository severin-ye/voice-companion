package com.severin.sumoer.voice;
import org.junit.Test;
import static org.junit.Assert.*;
public class CallIdlePolicyTest {
 @Test public void stopsAtTenMinutesSinceFinalUserSpeech(){assertFalse(CallIdlePolicy.expired(true,1000,600999));assertTrue(CallIdlePolicy.expired(true,1000,601000));assertFalse(CallIdlePolicy.expired(true,601000,601001));}
 @Test public void disabledAutoEndAndClockRollbackDoNotStop(){assertFalse(CallIdlePolicy.expired(false,0,3600000));assertFalse(CallIdlePolicy.expired(true,5000,1000));}
}
