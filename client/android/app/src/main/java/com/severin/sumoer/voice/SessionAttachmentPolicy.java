package com.severin.sumoer.voice;

/** Only the active call's terminal attachment receipt can stop its lifetime. */
final class SessionAttachmentPolicy {
    private SessionAttachmentPolicy() {}

    static boolean isEnded(String currentSession, String receiptSession, String status, boolean stopped) {
        return !stopped && currentSession != null && !currentSession.isEmpty()
            && currentSession.equals(receiptSession) && "ended".equals(status);
    }
}
