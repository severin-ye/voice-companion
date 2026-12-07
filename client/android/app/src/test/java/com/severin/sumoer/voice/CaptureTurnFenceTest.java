package com.severin.sumoer.voice;
import org.junit.Test;
import static org.junit.Assert.*;
import java.util.*;
public class CaptureTurnFenceTest {
 @Test public void queuedOnsetCannotRecreateDiscardedCandidateAndFinalizedCandidateSurvives(){
  CaptureTurnFence fence=new CaptureTurnFence();Map<String,String> candidates=new HashMap<>();
  candidates.put("finalized","old_response");Queue<Runnable> queue=new ArrayDeque<>();
  queue.add(()->{if(fence.accepts("unfinished"))candidates.put("unfinished","response");});
  fence.discard("unfinished");candidates.remove("unfinished");
  queue.add(()->fence.drained("unfinished"));while(!queue.isEmpty())queue.remove().run();
  assertFalse(candidates.containsKey("unfinished"));assertEquals("old_response",candidates.get("finalized"));assertTrue(fence.accepts("new_turn"));
 }
}
