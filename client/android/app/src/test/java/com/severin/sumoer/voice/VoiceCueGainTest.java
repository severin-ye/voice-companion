package com.severin.sumoer.voice;
import org.junit.Test;
import static org.junit.Assert.*;
public class VoiceCueGainTest {
    @Test public void userSuppliedCuesDoNotInheritLegacyBoost() {
        assertEquals(.85,VoiceCueGain.forCall("connected",.85,false),.000001);
        assertEquals(.85,VoiceCueGain.forCall("ready",.85,false),.000001);
        assertEquals(.85*.65,VoiceCueGain.forCall("ready",.85,true),.000001);
        assertEquals(.85*.65,VoiceCueGain.forCall("connected",.85,true),.000001);
    }
    @Test public void callAndPreviewUseSameProfilesWithoutClampingBoost() {
        assertEquals(.85*2.7,VoiceCueGain.forCall("end",.85,false),.000001);
        assertEquals(.85*2.3,VoiceCueGain.forCall("end",.85,true),.000001);
        assertEquals(.45*1.7*.631,VoiceCueGain.forCall("search-deep",.45,true),.000001);
    }
    @Test public void pcmBoostSaturatesWithoutWrappingAndKeepsSourceUnchanged() {
        byte[] input={0x10,0x27,0x30,0x75,0,(byte)0x80};
        byte[] output=VoiceCueGain.scale(input,0,input.length,2);
        assertArrayEquals(new byte[]{0x20,0x4e,(byte)0xff,0x7f,0,(byte)0x80},output);
        assertEquals(0x10,input[0]);
    }
}
