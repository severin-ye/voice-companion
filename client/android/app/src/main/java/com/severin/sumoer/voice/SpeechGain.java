package com.severin.sumoer.voice;

/** Signed little-endian PCM16 gain. Queued source samples remain untouched. */
final class SpeechGain {
    static void apply(byte[] source,int offset,int length,byte[] target,double gain) {
        if ((offset&1)!=0 || (length&1)!=0 || offset<0 || length<0 || offset>source.length-length || length>target.length)
            throw new IllegalArgumentException("Unaligned PCM16 gain buffer");
        if(gain==1){System.arraycopy(source,offset,target,0,length);return;}
        if(gain==0){java.util.Arrays.fill(target,0,length,(byte)0);return;}
        for(int at=0;at<length;at+=2){
            int sample=(short)((source[offset+at]&255)|(source[offset+at+1]<<8));
            double scaled=sample/32768.0*gain, magnitude=Math.abs(scaled);
            if(magnitude>.9)scaled=Math.copySign(1-.1/(1+(magnitude-.9)/.1),scaled);
            int result=(int)Math.max(-32768,Math.min(32767,Math.round(scaled*32768)));
            target[at]=(byte)result;target[at+1]=(byte)(result>>8);
        }
    }
    private SpeechGain() {}
}
