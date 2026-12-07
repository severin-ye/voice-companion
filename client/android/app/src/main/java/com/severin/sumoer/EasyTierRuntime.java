package com.severin.sumoer;

import android.content.Context;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;

/** One embedded no-TUN process, retained independently by UI, call and bounded job owners. */
public final class EasyTierRuntime {
    private static Process process;
    private static RemotePolicy.Spec current;
    private static final Set<Lease> owners=new HashSet<>();
    private static volatile Mapping mapping;
    private static final ExecutorService cleanup=Executors.newSingleThreadExecutor(r->new Thread(r,"sumoer-remote-release"));
    private EasyTierRuntime() { }
    static void stopAll(){cleanup.execute(()->{synchronized(EasyTierRuntime.class){stop();}});}
    private static final class Mapping { final String origin;final int port;final Process process; Mapping(String o,int p,Process child){origin=o;port=p;process=child;} }
    public static final class Lease implements AutoCloseable {
        public final int localPort;
        private boolean closed;
        private Lease(int port){localPort=port;}
        @Override public synchronized void close(){ if(closed)return;closed=true;cleanup.execute(()->release(this)); }
    }
    public static Integer localPort(String origin) { Mapping m=mapping;return m!=null && m.origin.equals(OriginPolicy.origin(origin)) && m.process.isAlive()?m.port:null; }
    public static Map<String,Object> status() { Mapping m=mapping;Map<String,Object> result=new HashMap<>();boolean running=m!=null&&m.process.isAlive();result.put("running",running);result.put("localPort",running?m.port:null);return result; }
    public static Lease acquireStored(Context context,String origin) throws Exception {
        RemotePolicy.Spec spec=RemoteCredentials.get(context,origin);
        if(spec==null) {
            if("10.144.144.1".equals(new URI(origin).getHost())) throw new IOException("Remote pairing unavailable");
            return null;
        }
        return acquire(context,spec);
    }
    public static Lease acquire(Context context,RemotePolicy.Spec spec) throws Exception {
        // UI release returns before its slow process cleanup. Serialize the next
        // acquisition behind that release instead of racing the old owners.
        Future<Lease> task=cleanup.submit(()->acquireOwned(context,spec));
        try { return task.get(12,TimeUnit.SECONDS); }
        catch(ExecutionException failed) { Throwable cause=failed.getCause();if(cause instanceof Exception)throw (Exception)cause;throw new IOException("Remote startup failed",cause); }
        catch(TimeoutException timeout) { task.cancel(true);throw new IOException("Remote startup timed out",timeout); }
    }
    private static synchronized Lease acquireOwned(Context context,RemotePolicy.Spec spec) throws Exception {
        if(process!=null && !process.isAlive()) { stop(); }
        if(process!=null) {
            if(!current.same(spec)) throw new IOException("另一配对仍由界面或通话使用，请先结束");
            Lease lease=new Lease(mapping.port);owners.add(lease);return lease;
        }
        File executable=new File(context.getApplicationInfo().nativeLibraryDir,"libeasytier.so");
        if(!executable.isFile() || !executable.canExecute()) throw new IOException("嵌入式远程组件不可用");
        int port;
        try(ServerSocket reserve=new ServerSocket(0,1,InetAddress.getByName("127.0.0.1"))){port=reserve.getLocalPort();}
        File config=File.createTempFile("remote-",".toml",context.getFilesDir());
        Process child=null;
        try {
            if(!config.setReadable(false,false) || !config.setWritable(false,false) || !config.setReadable(true,true) || !config.setWritable(true,true)) throw new IOException("Private remote config unavailable");
            try(FileOutputStream output=new FileOutputStream(config)){output.write(spec.config(port).getBytes(StandardCharsets.UTF_8));}
            ProcessBuilder launch=new ProcessBuilder(executable.getAbsolutePath(),"--config-file",config.getAbsolutePath(),"--rpc-portal","127.0.0.1:0").redirectErrorStream(true);
            Map<String,String> inherited=new HashMap<>(launch.environment());launch.environment().clear();
            for(String key:new String[]{"ANDROID_ROOT","ANDROID_DATA","ANDROID_RUNTIME_ROOT","ANDROID_TZDATA_ROOT","ANDROID_I18N_ROOT","PATH","TMPDIR","HOME"}) if(inherited.containsKey(key))launch.environment().put(key,inherited.get(key));
            child=launch.start();
            final Process drain=child;new Thread(()->{try(InputStream in=drain.getInputStream()){byte[] buffer=new byte[4096];while(in.read(buffer)!=-1){} }catch(IOException ignored){}},"sumoer-remote-output").start();
            long deadline=System.nanoTime()+TimeUnit.SECONDS.toNanos(8);boolean ready=false;
            while(System.nanoTime()<deadline && child.isAlive()) {
                if(Thread.currentThread().isInterrupted()) throw new InterruptedException();
                try(Socket probe=new Socket()){probe.connect(new InetSocketAddress("127.0.0.1",port),150);ready=true;break;}catch(IOException unavailable){Thread.sleep(60);}
            }
            if(!ready) throw new IOException("远程组件启动失败");
            // A listening forward proves config load only; HTTP health must verify the actual peer.
            if(!config.delete()) throw new IOException("Private remote config cleanup failed");
            RemoteCredentials.put(context,spec);
            CallDiagnostics.init(context);CallDiagnostics.event("remote_started");
            final Process monitored=child;new Thread(()->{try{int code=monitored.waitFor();CallDiagnostics.event("remote_exit","code",code);}catch(InterruptedException e){Thread.currentThread().interrupt();}},"sumoer-remote-exit").start();
            process=child;current=spec;mapping=new Mapping(spec.origin,port,child);
            Lease lease=new Lease(port);owners.add(lease);return lease;
        } catch(Exception failure) { if(child!=null)terminate(child);throw failure; }
        finally { if(config.exists()&&!config.delete())config.deleteOnExit(); }
    }
    private static synchronized void release(Lease lease) { owners.remove(lease);if(owners.isEmpty())stop(); }
    private static void stop(){ mapping=null;if(process!=null)terminate(process);process=null;current=null;owners.clear(); }
    private static void terminate(Process child) { child.destroy();try{if(!child.waitFor(1200,TimeUnit.MILLISECONDS)){child.destroyForcibly();child.waitFor(1200,TimeUnit.MILLISECONDS);}}catch(InterruptedException interrupted){child.destroyForcibly();Thread.currentThread().interrupt();} }
}
