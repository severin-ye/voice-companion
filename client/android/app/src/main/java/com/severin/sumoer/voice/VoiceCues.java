package com.severin.sumoer.voice;

import android.content.Context;
import org.json.JSONObject;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import android.media.AudioFormat;
import android.media.AudioTrack;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Bundled PCM WAV cues use the same communication route as speech. No temporary audio files. */
public final class VoiceCues implements AutoCloseable {
    private final Context context;
    private AudioTrack track;
    public VoiceCues(Context context) { this.context=context; }
    public synchronized void play(String kind, JSONObject settings, boolean sleep) throws Exception {
        boolean search=kind.startsWith("search-");
        if (!settings.optBoolean("enabled",true) || !settings.optBoolean(search ? "searchEnabled" : kind.equals("connected") ? "readyEnabled" : kind+"Enabled",true)) return;
        playAtGain(kind,VoiceCueGain.forCall(kind,settings.optDouble(search?"searchVolume":"volume",search?.45:.85),sleep));
    }
    public synchronized void playAtGain(String kind,double gain) throws Exception {
        stop();
        byte[] wav;
        try (InputStream in=context.getAssets().open("voice-cues/"+kind+".wav"); ByteArrayOutputStream out=new ByteArrayOutputStream()) {
            byte[] buffer=new byte[8192]; int n; while ((n=in.read(buffer))!=-1) { out.write(buffer,0,n); if (out.size()>1024*1024) throw new IllegalStateException("Cue asset too large"); }
            wav=out.toByteArray();
        }
        ByteBuffer data=ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN);
        int rate=0,channels=0,bits=0,offset=0,length=0;
        for (int pos=12;pos+8<=wav.length;) {
            int size=data.getInt(pos+4); if (size<0 || pos+8L+size>wav.length) break;
            String tag=new String(wav,pos,4,java.nio.charset.StandardCharsets.US_ASCII);
            if (tag.equals("fmt ") && size>=16) {
                if (data.getShort(pos+8)!=1) throw new IllegalStateException("Cue must be PCM WAV");
                channels=data.getShort(pos+10); rate=data.getInt(pos+12); bits=data.getShort(pos+22);
            }
            if (tag.equals("data")) { offset=pos+8; length=size; }
            pos+=8+size+(size&1);
        }
        if (offset==0 || bits!=16 || (channels!=1 && channels!=2) || rate<8000) throw new IllegalStateException("Unsupported cue asset");
        track=new AudioTrack.Builder().setAudioAttributes(PcmPlayer.attributes()).setAudioFormat(new AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate)
            .setChannelMask(channels==1 ? AudioFormat.CHANNEL_OUT_MONO : AudioFormat.CHANNEL_OUT_STEREO).build())
            .setTransferMode(AudioTrack.MODE_STATIC).setBufferSizeInBytes(length).build();
        byte[] pcm=VoiceCueGain.scale(wav,offset,length,gain);
        track.setVolume(1f);
        if (track.write(pcm,0,pcm.length)!=pcm.length) { stop(); throw new IllegalStateException("Cue output unavailable"); }
        track.play();
    }
    synchronized void stop() {
        AudioTrack old=track; track=null;
        if (old!=null) {
            try { old.pause(); } catch (RuntimeException ignored) {}
            try { old.flush(); } catch (RuntimeException ignored) {}
            try { old.release(); } catch (RuntimeException ignored) {}
        }
    }
    @Override public void close() { stop(); }
}
