package com.severin.sumoer;

import java.net.URI;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;

/** Pure JVM part of endpoint-scoped certificate pairing. Does no DNS lookup. */
public final class LanTlsPolicy {
    private LanTlsPolicy() { }
    public static boolean hasPin(String pin) { return pin != null && !pin.isEmpty(); }
    public static URI validate(String origin, String pin) {
        try {
            URI uri = new URI(origin);
            if (pin == null || !pin.matches("[0-9a-f]{64}") || !"https".equals(uri.getScheme()) ||
                uri.getHost() == null || uri.getPort() == 0 || uri.getPort() < -1 || uri.getPort() > 65535 ||
                uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null ||
                !(uri.getRawPath().isEmpty() || "/".equals(uri.getRawPath())) || !privateHost(uri.getHost()))
                throw new IllegalArgumentException();
            return uri;
        } catch (Exception invalid) { throw new IllegalArgumentException("Invalid LAN certificate binding"); }
    }
    private static boolean privateHost(String host) {
        String[] pieces = host.split("\\.", -1);
        if (pieces.length == 4) {
            int[] bytes = new int[4];
            for (int i=0;i<4;i++) {
                if (!pieces[i].matches("0|[1-9][0-9]{0,2}")) return false;
                bytes[i]=Integer.parseInt(pieces[i]); if (bytes[i]>255) return false;
            }
            return bytes[0]==10 || bytes[0]==172 && bytes[1]>=16 && bytes[1]<=31 || bytes[0]==192 && bytes[1]==168;
        }
        // URI already validates IPv6 syntax; only unique-local addresses qualify.
        String ipv6=host.startsWith("[")?host.substring(1,host.length()-1):host;
        return ipv6.indexOf(':')>=0 && ipv6.indexOf('%')<0 && ipv6.matches("(?i)f[cd][0-9a-f]{2}:.*");
    }
    public static String unbracket(String host) { return host.startsWith("[")?host.substring(1,host.length()-1):host; }
    public static boolean matchesEndpoint(URI bound, String host, int port) {
        return unbracket(bound.getHost()).equalsIgnoreCase(unbracket(host)) && (bound.getPort()==-1?443:bound.getPort())==port;
    }
    public static String sha256(byte[] der) throws Exception {
        StringBuilder hex=new StringBuilder();
        for(byte b:MessageDigest.getInstance("SHA-256").digest(der)) hex.append(String.format(java.util.Locale.ROOT,"%02x",b & 255));
        return hex.toString();
    }
    public static void verify(X509Certificate[] chain, String pin) throws CertificateException {
        try {
            if (chain==null || chain.length==0 || !sha256(chain[0].getEncoded()).equals(pin)) throw new CertificateException("LAN certificate mismatch");
            chain[0].checkValidity();
        } catch (CertificateException e) { throw e; }
        catch (Exception e) { throw new CertificateException("LAN certificate mismatch",e); }
    }
}
