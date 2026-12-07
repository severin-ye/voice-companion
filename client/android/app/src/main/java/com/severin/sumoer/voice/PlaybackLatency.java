package com.severin.sumoer.voice;

import java.util.LinkedHashMap;

/** Same-device monotonic, playback-head-observed timing; no server wall clock. */
final class PlaybackLatency {
    private static final class Speech { final long at,order; Speech(long a,long o){at=a;order=o;} }
    private final LinkedHashMap<String,Speech> speech=new LinkedHashMap<>();
    private String response; private Long anchor; private long order,boundOrder=-1;
    synchronized void voice(String utterance,long at) {
        if(at<0)return;
        Speech previous=speech.get(utterance);
        speech.put(utterance,new Speech(at,previous==null?order++:previous.order));
        if(speech.size()>256)speech.remove(speech.keySet().iterator().next());
    }
    synchronized void bind(String utterance,String id) {
        Speech source=speech.remove(utterance);
        if(source==null||id.isEmpty()){response=null;anchor=null;return;}
        if(source.order<boundOrder)return;
        boundOrder=source.order;response=id;anchor=source.at;
    }
    synchronized Long played(String id,long now) {
        if(!id.equals(response)||anchor==null)return null;
        long elapsed=now-anchor;anchor=null;return elapsed<0?null:elapsed;
    }
    synchronized void retire(String id){if(id.equals(response)){response=null;anchor=null;}}
    synchronized void clear(){speech.clear();response=null;anchor=null;order=0;boundOrder=-1;}
}
