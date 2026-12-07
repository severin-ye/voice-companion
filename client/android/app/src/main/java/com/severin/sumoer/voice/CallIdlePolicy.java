package com.severin.sumoer.voice;

/** Only the final user transcript advances the caller's last-speech timestamp. */
public final class CallIdlePolicy {
    private CallIdlePolicy(){}
    public static boolean expired(boolean autoEnd,long lastFinalSpeech,long now){return expired(autoEnd,lastFinalSpeech,now,10);}
    public static boolean expired(boolean autoEnd,long lastFinalSpeech,long now,Object minutes){return autoEnd && now>=lastFinalSpeech && now-lastFinalSpeech>=VoicePreferences.minutes(minutes)*60000L;}
}
