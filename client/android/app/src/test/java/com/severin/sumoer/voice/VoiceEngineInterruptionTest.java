package com.severin.sumoer.voice;

import org.junit.Test;
import org.json.JSONObject;
import java.lang.reflect.*;
import java.util.*;
import static org.junit.Assert.*;

/** Runs the production control handlers without opening a microphone, socket or AudioTrack. */
public class VoiceEngineInterruptionTest {
    private static final class Call {
        final VoiceEngine engine;
        final PcmPlayerTest.Output output=new PcmPlayerTest.Output();
        final PcmPlayer player=new PcmPlayer(new PcmPlayerTest.Receipts(),output,false);
        Call() throws Exception {
            // Android's compile bootclasspath does not expose the host-JVM
            // allocator type; reflection keeps this device-free test host-only.
            Class<?> allocator=Class.forName("sun.misc.Unsafe");
            Field access=allocator.getDeclaredField("theUnsafe"); access.setAccessible(true);
            engine=(VoiceEngine)allocator.getMethod("allocateInstance",Class.class).invoke(access.get(null),VoiceEngine.class);
            set("connected",true); set("candidates",new HashMap<>()); set("cancelled",new HashSet<>());
            set("provisionalPause",new ProvisionalPlaybackPause()); set("captureTurns",new CaptureTurnFence());
            set("playbackLatency",new PlaybackLatency());
            set("durable",new VoiceRecovery(java.nio.file.Files.createTempDirectory("voice-engine-").toFile(),new JSONObject().put("sessionId","test"),8));
            set("enqueuedAudio",new HashSet<>());set("audioOffsets",new HashMap<>());
            set("player",player); set("cues",new VoiceCues(null));
            set("listener",(VoiceEngine.Listener)event->{});
        }
        void set(String name,Object value)throws Exception {Field f=VoiceEngine.class.getDeclaredField(name);f.setAccessible(true);f.set(engine,value);}
        Object get(String name)throws Exception {Field f=VoiceEngine.class.getDeclaredField(name);f.setAccessible(true);return f.get(engine);}
        void invoke(String name,Class<?>[] types,Object... args)throws Exception {
            Method m=VoiceEngine.class.getDeclaredMethod(name,types);m.setAccessible(true);
            try{m.invoke(engine,args);}catch(InvocationTargetException e){throw new AssertionError(e.getCause());}
        }
        void start(String id)throws Exception {invoke("speechStart",new Class<?>[]{String.class},id);}
        void message(String type,String response,String state)throws Exception {
            JSONObject value=new JSONObject().put("type",type).put("responseId",response);
            if(state!=null)value.put("state",state);
            invoke("handle",new Class<?>[]{String.class},value.toString());
        }
        void confirmed(String response,String utterance)throws Exception {
            invoke("handle",new Class<?>[]{String.class},new JSONObject().put("type","interruption_result")
                .put("responseId",response).put("utteranceId",utterance).put("confirmed",true).put("reason","speech").toString());
        }
        String attached(String id)throws Exception {
            JSONObject value=new JSONObject();invoke("attachCandidate",new Class<?>[]{JSONObject.class,String.class},value,id);
            return value.optString("interruptionResponseId");
        }
    }
    @Test public void speechAlreadyRecordingPausesFirstOutputAndBindsSameUtterance()throws Exception {
        for(boolean thinking:new boolean[]{false,true}) {
            Call c=new Call();if(thinking)c.message("status","a","thinking");c.start("u");
            c.message("status","a","speaking");c.player.enqueue("a",0,new byte[480]);c.player.pump();
            assertEquals("First output must stay paused while the user is still speaking",0,c.output.bytes.size());
            assertEquals("a",c.attached("u"));assertFalse(((Set<?>)c.get("cancelled")).contains("a"));
        }
    }
    @Test public void replacingOutputCannotReleaseCurrentRecordingPause()throws Exception {
        Call c=new Call();c.message("status","a","speaking");c.player.enqueue("a",0,new byte[480]);c.start("u");
        c.message("status","b","speaking");c.player.enqueue("b",0,new byte[480]);c.player.pump();
        assertEquals(0,c.output.bytes.size());assertEquals("b",c.attached("u"));
    }
    @Test public void currentErrorDropsOldPcmAndResponseButKeepsRecording()throws Exception {
        Call c=new Call();c.message("status","a","speaking");c.player.enqueue("a",0,new byte[480]);c.start("u");
        c.message("error","a",null);
        assertFalse(c.player.active());assertNull(c.get("activeResponse"));assertEquals("",c.attached("u"));
        c.message("status","b","speaking");c.player.enqueue("b",0,new byte[480]);c.player.pump();
        assertEquals(0,c.output.bytes.size());assertEquals("b",c.attached("u"));
    }
    @Test public void lateErrorCannotReleaseOrClearNewResponsesPause()throws Exception {
        Call c=new Call();c.message("status","b","speaking");c.player.enqueue("b",0,new byte[480]);c.start("u");
        c.message("error","a",null);c.player.pump();
        assertEquals("b",c.get("activeResponse"));assertEquals("b",c.attached("u"));assertEquals(0,c.output.bytes.size());
    }
    @Test public void outputBoundAfterSpeechStillRequiresServerAsrToCommit()throws Exception {
        Call c=new Call();c.start("u");c.message("status","a","speaking");c.player.enqueue("a",0,new byte[480]);
        assertFalse(((Set<?>)c.get("cancelled")).contains("a"));assertEquals("a",c.attached("u"));
        c.confirmed("a","u");assertTrue(((Set<?>)c.get("cancelled")).contains("a"));assertNull(c.get("activeResponse"));assertFalse(c.player.active());
    }
    @Test public void finishedRecordingDoesNotPauseLaterOutput()throws Exception {
        Call c=new Call();c.start("u");c.set("recordingUtterance",null);c.set("userSpeaking",false);
        c.message("status","a","speaking");c.player.enqueue("a",0,new byte[480]);c.player.pump();
        assertEquals(480,c.output.bytes.size());assertEquals("",c.attached("u"));
    }
}
