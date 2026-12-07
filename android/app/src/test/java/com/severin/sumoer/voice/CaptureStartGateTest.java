package com.severin.sumoer.voice;
import org.junit.Test;
import static org.junit.Assert.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

public class CaptureStartGateTest {
    @Test public void cancellationDuringModelPreparationCannotReopenTheMicrophone() throws Exception {
        CaptureStartGate gate=new CaptureStartGate(); CountDownLatch ready=new CountDownLatch(1),release=new CountDownLatch(1);
        AtomicInteger starts=new AtomicInteger(); ExecutorService worker=Executors.newSingleThreadExecutor();
        try {
            Future<Boolean> result=worker.submit(()->{ready.countDown(); release.await(); return gate.tryStart(()->true,starts::incrementAndGet);});
            assertTrue(ready.await(1,TimeUnit.SECONDS)); gate.close(()->{}); release.countDown();
            assertFalse(result.get(1,TimeUnit.SECONDS)); assertEquals(0,starts.get());
        } finally {release.countDown();worker.shutdownNow();}
    }
    @Test public void closeSerializesWithAnAlreadyStartingRecorderAndLeavesItStopped() throws Exception {
        CaptureStartGate gate=new CaptureStartGate(); AtomicBoolean recording=new AtomicBoolean();
        CountDownLatch starting=new CountDownLatch(1),finishStart=new CountDownLatch(1),closed=new CountDownLatch(1);
        ExecutorService workers=Executors.newFixedThreadPool(2);
        try {
            Future<Boolean> result=workers.submit(()->gate.tryStart(()->true,()->{
                recording.set(true); starting.countDown();
                try {if(!finishStart.await(1,TimeUnit.SECONDS)) throw new AssertionError("start timeout");} catch(InterruptedException interrupted){throw new AssertionError(interrupted);}
            }));
            assertTrue(starting.await(1,TimeUnit.SECONDS));
            workers.submit(()->{gate.close(()->recording.set(false));closed.countDown();});
            assertFalse(closed.await(30,TimeUnit.MILLISECONDS)); finishStart.countDown();
            assertTrue(result.get(1,TimeUnit.SECONDS)); assertTrue(closed.await(1,TimeUnit.SECONDS)); assertFalse(recording.get());
            assertFalse(gate.tryStart(()->true,()->recording.set(true)));
        } finally {finishStart.countDown();workers.shutdownNow();}
    }
}
