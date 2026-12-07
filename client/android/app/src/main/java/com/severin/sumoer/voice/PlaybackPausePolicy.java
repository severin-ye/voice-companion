package com.severin.sumoer.voice;
/** Independent pause causes: focus gain must never resume a pending interruption. */
final class PlaybackPausePolicy {
 private boolean focus, interruption, closed;
 void focusLost(boolean lost){focus=lost;}
 void interrupt(boolean pending){interruption=pending;}
 void close(){closed=true;}
 boolean paused(){return closed||focus||interruption;}
}
