package com.severin.sumoer.voice;
/** Local settings contract, deliberately identical to the Dart implementation. */
public final class VoicePreferences {
    public static double speechVolume(Object value) {
        if (!(value instanceof Number)) return 1;
        double gain=((Number)value).doubleValue();
        return Double.isFinite(gain) ? Math.max(0,Math.min(3,gain)) : 1;
    }
    public static String sensitivity(Object value) {
        return "balanced".equals(value) ? "balanced" : "noiseResistant".equals(value) ? "noiseResistant" : "sensitive";
    }
    public static int minutes(Object value) {
        if (!(value instanceof Integer) && !(value instanceof Long)) return 10;
        long n=((Number)value).longValue(); return n>=1 && n<=120 ? (int)n : 10;
    }
    public static int recoveryWindowSeconds(Object value){return bounded(value,30,600,120);}
    public static int recoveryCacheMiB(Object value){return bounded(value,8,128,32);}
    private static int bounded(Object value,int min,int max,int fallback){if(!(value instanceof Integer) && !(value instanceof Long))return fallback;long n=((Number)value).longValue();return n>=min && n<=max?(int)n:fallback;}
    private VoicePreferences() {}
}
