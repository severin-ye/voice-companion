package com.severin.sumoer.voice;
import java.util.HashSet;
import java.util.Set;
/** Control-executor fence for callbacks already queued by a discarded capture turn. */
final class CaptureTurnFence {
 private final Set<String> discarded=new HashSet<>();
 void discard(String id){if(id!=null)discarded.add(id);}
 boolean accepts(String id){return !discarded.contains(id);}
 void drained(String id){discarded.remove(id);}
}
