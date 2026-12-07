package com.severin.sumoer;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.concurrent.*;
import org.junit.Test;
import static org.junit.Assert.*;

public class BluetoothMuxTest {
 private static final class Pair implements AutoCloseable {
  final Socket client,server;Pair()throws Exception{try(ServerSocket l=new ServerSocket(0,1,InetAddress.getByName("127.0.0.1"))){client=new Socket("127.0.0.1",l.getLocalPort());server=l.accept();client.setSoTimeout(2000);server.setSoTimeout(2000);}}public void close()throws Exception{client.close();server.close();}
 }
 private static final class Harness implements AutoCloseable {
  final Pair link=new Pair();final BluetoothMux mux;
  Harness()throws Exception{Thread echo=new Thread(()->{try{byte[] hello=new byte[8];BluetoothMux.readFully(link.server.getInputStream(),hello);for(byte b:hello){link.server.getOutputStream().write(b);link.server.getOutputStream().flush();}}catch(Exception e){throw new RuntimeException(e);}});echo.start();mux=new BluetoothMux(link.client.getInputStream(),link.client.getOutputStream(),link.client);echo.join(1000);}
  public void close()throws Exception{mux.close();link.close();}
  void send(int type,int id,byte[] bytes)throws Exception{byte[] h=new byte[9];h[0]=(byte)type;BluetoothMux.number(h,1,id);BluetoothMux.number(h,5,bytes.length);for(byte b:h){link.server.getOutputStream().write(b);link.server.getOutputStream().flush();}for(byte b:bytes){link.server.getOutputStream().write(b);link.server.getOutputStream().flush();}}
  int[] frame()throws Exception{byte[] h=new byte[9];BluetoothMux.readFully(link.server.getInputStream(),h);int n=BluetoothMux.number(h,5);byte[] b=new byte[n];BluetoothMux.readFully(link.server.getInputStream(),b);return new int[]{h[0],BluetoothMux.number(h,1),n,n>0?b[0]&255:0};}
 }
 private static void eventuallyClosed(BluetoothMux m)throws Exception{long end=System.nanoTime()+TimeUnit.SECONDS.toNanos(2);while(m.alive()&&System.nanoTime()<end)Thread.sleep(5);assertFalse(m.alive());}
 @Test public void fragmentedFramesKeepTwoBinaryStreamsIsolated()throws Exception{try(Harness h=new Harness();Pair a=new Pair();Pair b=new Pair()){h.mux.open(a.server);h.mux.open(b.server);assertArrayEquals(new int[]{1,1,0,0},h.frame());assertArrayEquals(new int[]{1,2,0,0},h.frame());h.send(2,2,new byte[]{0,(byte)255,42});h.send(2,1,new byte[]{99});byte[] data=new byte[3];BluetoothMux.readFully(b.client.getInputStream(),data);assertArrayEquals(new byte[]{0,(byte)255,42},data);assertEquals(99,a.client.getInputStream().read());a.client.getOutputStream().write(new byte[]{37});assertArrayEquals(new int[]{2,1,1,37},h.frame());}}
 @Test public void resetOnlyClosesItsStreamAndToleratesLateFrames()throws Exception{try(Harness h=new Harness();Pair a=new Pair();Pair b=new Pair()){h.mux.open(a.server);h.mux.open(b.server);h.frame();h.frame();h.send(4,1,new byte[0]);assertEquals(-1,a.client.getInputStream().read());h.send(2,1,new byte[]{3});h.send(3,1,new byte[0]);h.send(2,2,new byte[]{44});assertEquals(44,b.client.getInputStream().read());assertTrue(h.mux.alive());}}
 @Test public void neverOpenedAndIllegalFrameTypesTerminateSession()throws Exception{try(Harness h=new Harness()){h.send(2,99,new byte[]{1});eventuallyClosed(h.mux);}try(Harness h=new Harness()){h.send(1,1,new byte[0]);eventuallyClosed(h.mux);}try(Harness h=new Harness()){h.send(2,1,new byte[0]);eventuallyClosed(h.mux);}}
 @Test public void closeFencesLateOpen()throws Exception{try(Harness h=new Harness();Pair p=new Pair()){h.mux.close();try{h.mux.open(p.server);fail();}catch(IOException expected){}assertFalse(h.mux.alive());}}
 @Test public void oversizedPayloadAndZeroIdAreRejectedBeforePayloadRead()throws Exception{for(int[] invalid:new int[][]{{2,1,16385},{2,0,1},{3,1,1}}){try(Harness h=new Harness()){byte[] frame=new byte[9];frame[0]=(byte)invalid[0];BluetoothMux.number(frame,1,invalid[1]);BluetoothMux.number(frame,5,invalid[2]);h.link.server.getOutputStream().write(frame);h.link.server.getOutputStream().flush();eventuallyClosed(h.mux);}}}
 @Test public void malformedHelloIsRejected()throws Exception{InputStream input=new ByteArrayInputStream(new byte[8]);try{new BluetoothMux(input,new ByteArrayOutputStream(),()->{});fail();}catch(IOException expected){}}
}
