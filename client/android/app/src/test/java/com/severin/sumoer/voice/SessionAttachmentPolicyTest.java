package com.severin.sumoer.voice;

import org.junit.Test;
import static org.junit.Assert.*;

public class SessionAttachmentPolicyTest {
    @Test public void onlyCurrentActiveSessionEndedReceiptStopsCall() {
        assertTrue(SessionAttachmentPolicy.isEnded("current", "current", "ended", false));
        assertFalse(SessionAttachmentPolicy.isEnded("current", "other", "ended", false));
        assertFalse(SessionAttachmentPolicy.isEnded("current", "", "ended", false));
        assertFalse(SessionAttachmentPolicy.isEnded("", "", "ended", false));
    }

    @Test public void attachedAndUnknownReceiptsHaveNoAction() {
        assertFalse(SessionAttachmentPolicy.isEnded("current", "current", "attached", false));
        assertFalse(SessionAttachmentPolicy.isEnded("current", "current", "unknown", false));
        assertFalse(SessionAttachmentPolicy.isEnded("current", "other", "attached", false));
    }

    @Test public void manualOrSilenceStopCannotBeChangedByLateReceipt() {
        assertFalse(SessionAttachmentPolicy.isEnded("current", "current", "ended", true));
        assertFalse(SessionAttachmentPolicy.isEnded("current", "current", "attached", true));
    }
}
