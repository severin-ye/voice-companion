package com.severin.sumoer.voice;

import java.util.function.BooleanSupplier;

/** Serializes the final microphone start with permanent call cancellation. */
final class CaptureStartGate {
    private boolean closed;

    synchronized boolean tryStart(BooleanSupplier live, Runnable start) {
        if (closed || !live.getAsBoolean()) return false;
        start.run();
        return true;
    }

    synchronized void close(Runnable stop) {
        if (closed) return;
        closed=true;
        stop.run();
    }
}
