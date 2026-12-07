package com.severin.sumoer;

import java.net.URI;
import java.util.Locale;

/** Deliberately independent of Android so transport trust rules can be unit tested. */
public final class OriginPolicy {
    private OriginPolicy() { }
    public static String origin(String url) {
        try {
            URI uri = new URI(url);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null || uri.getPort() < -1 || uri.getPort() > 65535) throw new IllegalArgumentException();
            String host = uri.getHost().toLowerCase(Locale.ROOT);
            int port = uri.getPort();
            return "https://" + host + (port == -1 || port == 443 ? "" : ":" + port);
        } catch (Exception e) { throw new IllegalArgumentException("请输入有效的 HTTPS 服务地址"); }
    }
    public static boolean sameOrigin(String configured, String target) {
        try { return origin(configured).equals(origin(target)); } catch (IllegalArgumentException e) { return false; }
    }
    public static boolean voiceAllowed(String configured, String target) {
        try {
            URI uri = new URI(target);
            return "wss".equalsIgnoreCase(uri.getScheme()) && uri.getRawQuery() == null && uri.getRawFragment() == null && "/api/voice".equals(uri.getRawPath()) && sameOrigin(configured, "https" + target.substring(target.indexOf(':')));
        } catch (Exception e) { return false; }
    }
}
