package com.severin.sumoer;

import java.net.URI;
import java.io.IOException;
import java.security.cert.X509Certificate;
import javax.net.ssl.*;
import okhttp3.OkHttpClient;

/** A new client per pairing; the system trust store is never changed. */
public final class LanTls {
    private LanTls() { }
    public static OkHttpClient.Builder configure(OkHttpClient.Builder builder, String origin, String pin) {
        Integer remotePort=ConnectionRuntime.localPort(origin);
        if(remotePort==null)remotePort=EasyTierRuntime.localPort(origin);
        return configureLocal(builder,origin,pin,remotePort);
    }
    static OkHttpClient.Builder configureLocal(OkHttpClient.Builder builder,String origin,String pin,Integer remotePort) {
        if(remotePort==null && "10.144.144.1".equals(URI.create(origin).getHost())) throw new IllegalStateException("Remote transport unavailable");
        if(remotePort!=null) {
            if(!LanTlsPolicy.hasPin(pin)) throw new IllegalArgumentException("Remote TLS pin required");
            URI remote=URI.create(origin);
            builder.socketFactory(new RemoteSocketFactory(remote.getHost(),remote.getPort()==-1?443:remote.getPort(),remotePort)).proxy(java.net.Proxy.NO_PROXY);
        }
        if (!LanTlsPolicy.hasPin(pin)) return builder;
        final URI bound=LanTlsPolicy.validate(origin,pin);
        try {
            X509TrustManager trust=new X509TrustManager() {
                public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
                public void checkClientTrusted(X509Certificate[] chain,String auth) throws java.security.cert.CertificateException { throw new java.security.cert.CertificateException("Client TLS unsupported"); }
                public void checkServerTrusted(X509Certificate[] chain,String auth) throws java.security.cert.CertificateException { LanTlsPolicy.verify(chain,pin); }
            };
            SSLContext ssl=SSLContext.getInstance("TLS"); ssl.init(null,new TrustManager[]{trust},null);
            return builder.sslSocketFactory(ssl.getSocketFactory(),trust)
                .hostnameVerifier((host,session)->LanTlsPolicy.unbracket(bound.getHost()).equalsIgnoreCase(LanTlsPolicy.unbracket(host)))
                .followRedirects(false).followSslRedirects(false)
                .addInterceptor(chain->{
                    okhttp3.HttpUrl url=chain.request().url();
                    if (!url.isHttps() || !LanTlsPolicy.matchesEndpoint(bound,url.host(),url.port())) throw new IOException("LAN endpoint mismatch");
                    return chain.proceed(chain.request());
                });
        } catch (java.security.GeneralSecurityException e) { throw new IllegalStateException("LAN TLS unavailable",e); }
    }
}
