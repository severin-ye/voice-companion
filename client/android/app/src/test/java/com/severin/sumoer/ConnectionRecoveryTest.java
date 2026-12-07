package com.severin.sumoer;

import org.junit.Test;
import static org.junit.Assert.*;

public class ConnectionRecoveryTest {
    @Test public void interruptedHandshakeRetainsPairButRejectedCertificateStops() {
        javax.net.ssl.SSLHandshakeException interrupted=new javax.net.ssl.SSLHandshakeException("terminated during handshake");
        interrupted.initCause(new java.io.EOFException());
        assertEquals("transport",ConnectionRuntime.categorize(interrupted).code);
        javax.net.ssl.SSLHandshakeException rejected=new javax.net.ssl.SSLHandshakeException("certificate");
        rejected.initCause(new java.security.cert.CertificateException("pin mismatch"));
        assertEquals("tls",ConnectionRuntime.categorize(rejected).code);
        assertEquals("tls",ConnectionRuntime.categorize(new javax.net.ssl.SSLPeerUnverifiedException("pin")).code);
    }
    @Test public void controlFailuresDoNotAuthorizeBreakingHealthyStreams() {
        assertFalse(ConnectionRuntime.shouldReplaceRoute(true, true, false));
        assertFalse(ConnectionRuntime.shouldReplaceRoute(true, false, true));
        assertFalse(ConnectionRuntime.shouldReplaceRoute(false, true, false));
        assertTrue(ConnectionRuntime.shouldReplaceRoute(false, false, false));
    }
    @Test public void sameComputerUsesSavedLatestEndpointsAndToken() {
        java.util.Map<String,Object> old=new java.util.HashMap<>();
        old.put("origin",ConnectionPolicy.ORIGIN);old.put("token","a".repeat(43));old.put("certificateSha256","a".repeat(64));old.put("lanOrigins",java.util.Arrays.asList("https://192.168.1.20:1234"));
        java.util.Map<String,Object> saved=new java.util.HashMap<>(old);saved.put("token","b".repeat(43));saved.put("lanOrigins",java.util.Arrays.asList("https://192.168.1.21:5678"));
        ConnectionPolicy authoritative=ConnectionPolicy.authoritative(new ConnectionPolicy(old),new ConnectionPolicy(saved));
        assertEquals(5678,authoritative.lan.get(0).getPort());assertEquals("b".repeat(43),authoritative.token);
        assertEquals("https://192.168.1.21:5678",authoritative.lan.get(0).toString());
        assertEquals("https://192.168.1.20:1234",authoritative.lan.get(1).toString());
        java.util.Map<String,Object> stale=new java.util.HashMap<>(saved);stale.put("lanOrigins",java.util.Collections.emptyList());stale.put("bluetooth",java.util.Map.of("address","AA:BB:CC:DD:EE:FF","serviceUuid",ConnectionPolicy.UUID,"protocolVersion",1));
        assertEquals(saved.get("lanOrigins"),ConnectionPolicy.authoritative(new ConnectionPolicy(stale),new ConnectionPolicy(saved)).config.get("lanOrigins"));
        old.put("certificateSha256","c".repeat(64));assertEquals("c".repeat(64),ConnectionPolicy.authoritative(new ConnectionPolicy(old),new ConnectionPolicy(saved)).pin);
    }
    @Test public void bootstrapCandidateDoesNotMutateSavedTokenBeforePinnedVerification() {
        java.util.Map<String,Object> config=new java.util.HashMap<>();config.put("origin",ConnectionPolicy.ORIGIN);config.put("token","a".repeat(43));config.put("certificateSha256","a".repeat(64));config.put("lanOrigins",java.util.Arrays.asList("https://192.168.1.20:1234"));
        ConnectionPolicy saved=new ConnectionPolicy(config);
        assertSame(saved,saved.verifiedBootstrap("b".repeat(43),false));assertEquals("a".repeat(43),saved.token);
        ConnectionPolicy verified=saved.verifiedBootstrap("b".repeat(43),true);assertEquals("b".repeat(43),verified.token);assertEquals(saved.pin,verified.pin);assertEquals(saved.lan,verified.lan);assertEquals("a".repeat(43),saved.token);
    }
    @Test public void malformedSavedIdentityCannotBeSilentlyRegenerated() {
        assertTrue(ConnectionRuntime.validIdentity("01234567-89ab-cdef-0123-456789abcdef","a".repeat(43)));
        assertFalse(ConnectionRuntime.validIdentity("", "a".repeat(43)));
        assertFalse(ConnectionRuntime.validIdentity("01234567-89ab-cdef-0123-456789abcdef", "short"));
    }
    @Test public void securityErrorsNeverEnterTransportRecovery() {
        assertFalse(ConnectionRuntime.retryable("unauthorized"));assertFalse(ConnectionRuntime.retryable("tls"));assertFalse(ConnectionRuntime.retryable("pairing_corrupt"));assertFalse(ConnectionRuntime.retryable("cancelled"));
        assertTrue(ConnectionRuntime.retryable("timeout"));assertTrue(ConnectionRuntime.retryable("transport"));assertTrue(ConnectionRuntime.retryable("bluetooth_unavailable"));
    }
    @Test public void onlyOneWorkerCanOwnEachLiveEpoch() {
        ConnectionGate gate=new ConnectionGate();long epoch=gate.resume();assertTrue(gate.claimRecovery(epoch));assertFalse(gate.claimRecovery(epoch));gate.stop();assertFalse(gate.claimRecovery(epoch));long next=gate.resume();assertTrue(gate.claimRecovery(next));assertFalse(gate.accepts(epoch));
    }
    @Test public void recoveryBackoffIsBoundedAndExponential() {
        assertEquals(1000, ConnectionRuntime.recoveryDelay(1));
        assertEquals(2000, ConnectionRuntime.recoveryDelay(2));
        assertEquals(8000, ConnectionRuntime.recoveryDelay(4));
        assertEquals(30000, ConnectionRuntime.recoveryDelay(99));
    }
}
