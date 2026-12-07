package com.severin.sumoer;

import java.io.*;
import java.net.Socket;
import java.util.*;

/** Opaque TLS streams over the frozen SMBT v1 protocol. No audio or credential parsing. */
final class BluetoothMux implements AutoCloseable {
    static final byte[] HELLO={83,77,66,84,1,0,0,0};
    private final InputStream input;
    private final OutputStream output;
    private final AutoCloseable transport;
    private final LinkedHashMap<Integer,Stream> streams=new LinkedHashMap<>();
    private final LinkedHashMap<Integer,Long> dead=new LinkedHashMap<>();
    private final ArrayDeque<Frame> control=new ArrayDeque<>();
    private int next=1,queued,roundRobin;
    private boolean closed;
    private static final class Frame { final int type,id;final byte[] data;Frame(int t,int i,byte[] d){type=t;id=i;data=d;} }
    private static final class Stream {
        final int id;final Socket socket;final ArrayDeque<byte[]> outgoing=new ArrayDeque<>(),incoming=new ArrayDeque<>();int outBytes,inBytes;boolean closed,remoteClosed;
        Stream(int id,Socket socket){this.id=id;this.socket=socket;}
    }
    BluetoothMux(InputStream in,OutputStream out,AutoCloseable transport) throws IOException {
        input=in;output=out;this.transport=transport;
        output.write(HELLO);output.flush();byte[] echo=new byte[8];readFully(input,echo);if(!Arrays.equals(HELLO,echo))throw new IOException("Invalid Bluetooth hello");
        new Thread(this::readLoop,"sumoer-bt-read").start();new Thread(this::writeLoop,"sumoer-bt-write").start();
    }
    synchronized boolean alive(){return !closed;}
    synchronized void open(Socket socket) throws IOException {
        if(closed || streams.size()>=32 || next<=0)throw new IOException("Bluetooth stream capacity");
        Stream s=new Stream(next++,socket);streams.put(s.id,s);control.add(new Frame(1,s.id,new byte[0]));notifyAll();
        new Thread(()->localRead(s),"sumoer-bt-up").start();new Thread(()->localWrite(s),"sumoer-bt-down").start();
    }
    private void localRead(Stream s) {
        try { InputStream in=s.socket.getInputStream();byte[] buffer=new byte[16384];int n;
            while((n=in.read(buffer))!=-1) { byte[] data=Arrays.copyOf(buffer,n);synchronized(this){
                if(closed||s.closed)return;
                if(s.outBytes+s.inBytes+n>262144 || queued+n>2097152){terminate(s,4);return;}
                s.outgoing.add(data);s.outBytes+=n;queued+=n;notifyAll();
            }}
            // Preserve all queued DATA before CLOSE; writer emits the close after draining.
            synchronized(this){if(!s.closed){s.outgoing.add(new byte[0]);notifyAll();}}
        } catch(IOException failure){synchronized(this){terminate(s,4);}}
    }
    private void localWrite(Stream s) {
        try { OutputStream out=s.socket.getOutputStream();while(true){byte[] data;synchronized(this){
            while(!closed&&!s.closed&&s.incoming.isEmpty())wait();
            if(closed||s.closed)return;data=s.incoming.remove();s.inBytes-=data.length;queued-=data.length;
        }if(data.length==0){synchronized(this){terminate(s,0);}return;}out.write(data);out.flush();}}
        catch(Exception failure){synchronized(this){terminate(s,4);}}
    }
    private void readLoop() {
        try { while(true) {byte[] header=new byte[9];readFully(input,header);int type=header[0]&255,id=number(header,1),length=number(header,5);
            if(id<=0 || type<2 || type>4 || (type==2?(length<1||length>16384):length!=0))throw new IOException("Invalid Bluetooth frame");
            byte[] data=new byte[length];readFully(input,data);synchronized(this){
                if(closed)return;prune();Stream s=streams.get(id);
                if(s==null){if(dead.containsKey(id))continue;throw new IOException("Unknown Bluetooth stream");}
                if(s.remoteClosed)continue;
                if(type==4){terminate(s,0);continue;}
                if(type==3){s.remoteClosed=true;s.incoming.add(new byte[0]);notifyAll();continue;}
                if(s.outBytes+s.inBytes+length>262144 || queued+length>2097152){terminate(s,4);continue;}
                s.incoming.add(data);s.inBytes+=length;queued+=length;notifyAll();
            }}
        }catch(Exception failure){close();}
    }
    private void writeLoop() {
        try { while(true){Frame f=null;synchronized(this){while(!closed&&f==null){
            if(!control.isEmpty())f=control.remove();
            else {List<Stream> values=new ArrayList<>(streams.values());int count=values.size();for(int i=0;i<count;i++){
                Stream s=values.get(Math.floorMod(roundRobin++,count));if(!s.outgoing.isEmpty()){byte[] data=s.outgoing.remove();s.outBytes-=data.length;queued-=data.length;f=new Frame(data.length==0?3:2,s.id,data);if(data.length==0)terminate(s,0);break;}
            }}if(f==null)wait();
        }if(closed)return;}byte[] h=new byte[9];h[0]=(byte)f.type;number(h,1,f.id);number(h,5,f.data.length);output.write(h);output.write(f.data);output.flush();}}
        catch(Exception failure){close();}
    }
    private void prune(){long now=System.nanoTime();dead.entrySet().removeIf(e->now-e.getValue()>10_000_000_000L);while(dead.size()>64)dead.remove(dead.keySet().iterator().next());}
    private void terminate(Stream s,int reply){if(s.closed)return;s.closed=true;streams.remove(s.id);queued-=s.outBytes+s.inBytes;s.outgoing.clear();s.incoming.clear();dead.put(s.id,System.nanoTime());prune();if(reply!=0&&control.size()<64)control.add(new Frame(reply,s.id,new byte[0]));try{s.socket.close();}catch(IOException ignored){}notifyAll();}
    @Override public synchronized void close(){if(closed)return;closed=true;for(Stream s:new ArrayList<>(streams.values()))terminate(s,0);control.clear();try{transport.close();}catch(Exception ignored){}notifyAll();}
    static void readFully(InputStream in,byte[] b) throws IOException {int at=0,n;while(at<b.length){n=in.read(b,at,b.length-at);if(n<0)throw new EOFException();if(n>0)at+=n;}}
    static int number(byte[] b,int p){return (b[p]&255)<<24|(b[p+1]&255)<<16|(b[p+2]&255)<<8|b[p+3]&255;}
    static void number(byte[] b,int p,int n){for(int i=3;i>=0;i--){b[p+i]=(byte)n;n>>>=8;}}
}
