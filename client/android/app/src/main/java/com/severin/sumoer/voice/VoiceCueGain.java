package com.severin.sumoer.voice;

/** Same bundled-asset loudness profiles as the Flutter Windows client. */
public final class VoiceCueGain {
    private VoiceCueGain() { }
    public static double forCall(String kind,double volume,boolean sleep) {
        boolean search=kind.startsWith("search-");
        double profile=search ? (kind.equals("search-deep")?1.7:1.35)
            : kind.equals("end") ? (sleep?2.3:2.7) : (sleep?.65:1.0);
        return Math.max(0,Math.min(1,volume))*profile*(sleep&&search?.631:1);
    }
    public static byte[] scale(byte[] source,int offset,int length,double gain) {
        if(!Double.isFinite(gain)||gain<0||gain>4||length%2!=0) throw new IllegalArgumentException("Invalid cue gain");
        byte[] output=new byte[length];
        for(int i=0;i<length;i+=2) {
            short sample=(short)((source[offset+i]&255)|(source[offset+i+1]<<8));
            int scaled=(int)Math.max(-32768,Math.min(32767,Math.round(sample*gain)));
            output[i]=(byte)scaled;output[i+1]=(byte)(scaled>>8);
        }
        return output;
    }
}
