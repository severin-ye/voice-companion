package com.severin.sumoer;
import java.net.*;
import java.util.*;
import org.junit.Test;
import static org.junit.Assert.*;
public class RemotePolicyTest {
 private RemotePolicy.Spec valid() { return RemotePolicy.parse("https://10.144.144.1:8443","sumoer-0123456789abcdef0123456789abcdef","abcdefghijklmnopqrstuvwxyz0123456789_ABCD",Arrays.asList("tcp://public.easytier.cn:11010","tcp://us01.225284.xyz:11010")); }
 @Test public void canonical443AndIdentityAreStable() {
  RemotePolicy.Spec base=valid();
  RemotePolicy.Spec a=RemotePolicy.parse("https://10.144.144.1:443",base.networkName,base.networkSecret,base.peers);
  assertEquals("https://10.144.144.1",a.origin);
  assertTrue(base.same(valid()));
  assertFalse(base.same(a));
 }
 @Test public void rejectsMalformedIdentityAndDuplicatePeers() {
  RemotePolicy.Spec base=valid();
  for(String name:new String[]{"sumoer-wrong","sumoer-0123456789abcdef0123456789abcdef\"\n",null}) {
   try {RemotePolicy.parse(base.origin,name,base.networkSecret,base.peers);fail();}catch(IllegalArgumentException expected){}
  }
  try {RemotePolicy.parse(base.origin,base.networkName,base.networkSecret,Arrays.asList(base.peers.get(0),base.peers.get(0)));fail();}catch(IllegalArgumentException expected){}
 }
 @Test public void confinesNoTunConfig() { String c=valid().config(34567); assertTrue(c.contains("no_tun = true")); assertTrue(c.contains("listeners = []")); assertTrue(c.contains("relay_network_whitelist = \"\"")); assertTrue(c.contains("127.0.0.1:34567")); assertTrue(c.contains("10.144.144.1:8443")); assertTrue(c.contains("enable_exit_node = false")); }
 @Test public void rejectsInjectionAndUntrustedEndpoints() { for(String origin:new String[]{"https://10.144.144.2:8443","https://10.144.144.1:0","https://10.144.144.1:8443/path","https://u@10.144.144.1:8443","https://10.144.144.1:8443?q=x"}) { try { RemotePolicy.parse(origin,valid().networkName,valid().networkSecret,valid().peers); fail(origin); } catch(IllegalArgumentException expected){} } for(String peer:new String[]{"tcp://evil.test:11010","tcp://public.easytier.cn:11010/path","tcp://public.easytier.cn:11010\n[flags]"}) { try { RemotePolicy.parse(valid().origin,valid().networkName,valid().networkSecret,Arrays.asList(peer)); fail(peer); } catch(IllegalArgumentException expected){} } try { RemotePolicy.parse(valid().origin,valid().networkName,"secret\"\n[flags]",valid().peers); fail(); } catch(IllegalArgumentException expected){} }
 @Test public void socketFactoryRedirectsOnlyBoundEndpoint() throws Exception { try(ServerSocket listener=new ServerSocket(0,1,InetAddress.getByName("127.0.0.1"))) { RemoteSocketFactory factory=new RemoteSocketFactory("10.144.144.1",8443,listener.getLocalPort()); try(Socket socket=factory.createSocket()) { socket.connect(new InetSocketAddress("10.144.144.1",8443),1000); assertEquals(listener.getLocalPort(),socket.getPort()); try(Socket accepted=listener.accept()){assertTrue(accepted.isConnected());} } try(Socket socket=factory.createSocket()) { try { socket.connect(new InetSocketAddress("127.0.0.1",8443),100); fail(); } catch(java.io.IOException expected){} } } }
}
