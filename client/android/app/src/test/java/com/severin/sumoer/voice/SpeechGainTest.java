package com.severin.sumoer.voice;

import org.junit.Test;
import static org.junit.Assert.*;

public class SpeechGainTest {
    static byte[] pcm(int... samples) {
        byte[] bytes=new byte[samples.length*2];
        for(int i=0;i<samples.length;i++){bytes[i*2]=(byte)samples[i];bytes[i*2+1]=(byte)(samples[i]>>8);}
        return bytes;
    }
    static int sample(byte[] bytes,int i){return (short)((bytes[i*2]&255)|(bytes[i*2+1]<<8));}
    @Test public void unityPreservesEveryInt16AndZeroMutes(){
        byte[] source=new byte[65536*2];
        for(int i=0;i<65536;i++){source[i*2]=(byte)i;source[i*2+1]=(byte)(i>>8);}
        byte[] result=new byte[source.length];
        SpeechGain.apply(source,0,source.length,result,1);assertArrayEquals(source,result);
        SpeechGain.apply(source,0,source.length,result,0);assertArrayEquals(new byte[source.length],result);
    }
    @Test public void gainAndLimiterPreserveSignBoundsAndKnee(){
        byte[] source=pcm(0,1000,-1000,9830,-9830,32767,-32768),result=new byte[source.length];
        SpeechGain.apply(source,0,source.length,result,3);
        assertEquals(3000,sample(result,1));assertEquals(-3000,sample(result,2));
        assertEquals(29490,sample(result,3));assertEquals(-29490,sample(result,4));
        assertEquals((int)Math.round((1-.1/(1+((32767/32768.0*3)-.9)/.1))*32768),sample(result,5));
        assertTrue(sample(result,5)>29490 && sample(result,5)<=32767);
        assertTrue(sample(result,6)<-29490 && sample(result,6)>=-32768);
    }
    @Test public void invalidValuesResetAndFiniteValuesClamp(){
        for(Object value:new Object[]{null,"2",true,Double.NaN,Double.POSITIVE_INFINITY,Double.NEGATIVE_INFINITY})
            assertEquals(1,VoicePreferences.speechVolume(value),0);
        assertEquals(0,VoicePreferences.speechVolume(-5),0);
        assertEquals(3,VoicePreferences.speechVolume(9),0);
        assertEquals(1.25,VoicePreferences.speechVolume(1.25),0);
    }
}
