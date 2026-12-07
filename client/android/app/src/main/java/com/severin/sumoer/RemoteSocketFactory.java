package com.severin.sumoer;

import java.io.IOException;
import java.net.*;
import javax.net.SocketFactory;

/** Redirects TCP only, leaving HTTPS URI, SNI, Host and certificate checking bound to the origin. */
public final class RemoteSocketFactory extends SocketFactory {
    private final String host;
    private final int port,localPort;
    public RemoteSocketFactory(String host,int port,int localPort) { this.host=host;this.port=port;this.localPort=localPort; }
    @Override public Socket createSocket() { return new Socket() {
        @Override public void connect(SocketAddress endpoint,int timeout) throws IOException {
            if(!(endpoint instanceof InetSocketAddress)) throw new IOException("Remote endpoint mismatch");
            InetSocketAddress target=(InetSocketAddress)endpoint;
            if(target.getPort()!=port || !host.equals(target.getHostString())) throw new IOException("Remote endpoint mismatch");
            super.connect(new InetSocketAddress("127.0.0.1",localPort),timeout);
        }
        @Override public void connect(SocketAddress endpoint) throws IOException { connect(endpoint,0); }
    }; }
    @Override public Socket createSocket(String h,int p) throws IOException { Socket s=createSocket(); try { s.connect(new InetSocketAddress(h,p)); return s; } catch(IOException e) { s.close();throw e; } }
    @Override public Socket createSocket(InetAddress h,int p) throws IOException { return createSocket(h.getHostAddress(),p); }
    @Override public Socket createSocket(String h,int p,InetAddress local,int lp) throws IOException { Socket s=createSocket(); try { s.bind(new InetSocketAddress(local,lp));s.connect(new InetSocketAddress(h,p));return s; } catch(IOException e) { s.close();throw e; } }
    @Override public Socket createSocket(InetAddress h,int p,InetAddress local,int lp) throws IOException { return createSocket(h.getHostAddress(),p,local,lp); }
}
