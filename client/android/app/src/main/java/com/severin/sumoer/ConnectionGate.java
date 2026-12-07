package com.severin.sumoer;

/** Epoch fencing: a delayed connect can never resurrect an explicitly stopped runtime. */
final class ConnectionGate {
    private long epoch;
    private boolean suspended = true;
    private long recoveryEpoch=-1;
    synchronized long resume() { suspended=false;return ++epoch; }
    synchronized void stop() { suspended=true;++epoch; }
    synchronized boolean accepts(long value) { return !suspended && value==epoch; }
    synchronized boolean suspended() { return suspended; }
    synchronized long epoch() { return epoch; }
    synchronized boolean claimRecovery(long value) { if(!accepts(value)||recoveryEpoch==value)return false;recoveryEpoch=value;return true; }
    static boolean stopsStandby(String reason) { return "silence".equals(reason) || "stop".equals(reason); }
}
