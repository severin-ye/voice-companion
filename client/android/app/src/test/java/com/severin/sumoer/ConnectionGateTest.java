package com.severin.sumoer;
import org.junit.Test;
import static org.junit.Assert.*;
public class ConnectionGateTest {
 @Test public void delayedConnectCannotResurrectSuspendedStandby(){ConnectionGate g=new ConnectionGate();long before=g.resume();g.stop();assertFalse(g.accepts(before));assertTrue(g.suspended());long after=g.resume();assertFalse(g.accepts(before));assertTrue(g.accepts(after));}
 @Test public void onlySilenceAndExplicitStopEndStandby(){assertTrue(ConnectionGate.stopsStandby("silence"));assertTrue(ConnectionGate.stopsStandby("stop"));assertFalse(ConnectionGate.stopsStandby("manual"));assertFalse(ConnectionGate.stopsStandby("network"));}
}
