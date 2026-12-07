package com.severin.sumoer;

import org.junit.Test;
import static org.junit.Assert.*;

public class OriginPolicyTest {
    @Test public void httpsOriginDropsPairingSecrets() {
        assertEquals("https://example.com", OriginPolicy.origin("https://example.com/pair#access=secret"));
        assertEquals("https://example.com:8443", OriginPolicy.origin("https://example.com:8443/#access=secret"));
    }
    @Test public void unsafeOriginsAreRejected() {
        for (String url : new String[]{"http://example.com", "file:///tmp/a", "https://user:pass@example.com", "https://*.example.com"}) {
            try { OriginPolicy.origin(url); fail(url); } catch (IllegalArgumentException expected) { }
        }
    }
    @Test public void voiceUrlMustMatchOriginAndExactPath() {
        assertTrue(OriginPolicy.voiceAllowed("https://example.com", "wss://example.com/api/voice"));
        for (String url : new String[]{"ws://example.com/api/voice", "wss://evil.com/api/voice", "wss://example.com/api/voice/", "wss://example.com/api/voice?token=x"})
            assertFalse(OriginPolicy.voiceAllowed("https://example.com", url));
    }
}
