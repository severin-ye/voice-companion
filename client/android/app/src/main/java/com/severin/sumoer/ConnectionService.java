package com.severin.sumoer;

import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.os.*;

/** Waiting notification only; never acquires audio or a wake lock. */
public final class ConnectionService extends Service {
    private long ownerEpoch=-1;
    static final String STOP="com.severin.sumoer.CONNECTION_STOP";
    @Override public IBinder onBind(Intent intent){return null;}
    @Override public int onStartCommand(Intent intent,int flags,int startId){
        if(intent==null||STOP.equals(intent.getAction())||!Boolean.TRUE.equals(ConnectionRuntime.status().get("running"))){
            if(intent!=null&&STOP.equals(intent.getAction())){CallService.preempt();ConnectionRuntime.stop(this,"stop");}
            stopForeground(STOP_FOREGROUND_REMOVE);stopSelf();return START_NOT_STICKY;
        }
        ownerEpoch=ConnectionRuntime.currentEpoch();
        NotificationManager manager=getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel("connection","等待电脑连接",NotificationManager.IMPORTANCE_LOW));
        PendingIntent open=PendingIntent.getActivity(this,2,new Intent(this,MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stop=PendingIntent.getService(this,3,new Intent(this,ConnectionService.class).setAction(STOP),PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);
        Notification notification=new Notification.Builder(this,"connection").setSmallIcon(R.drawable.ic_sumoer).setContentTitle("语音陪伴助手等待电脑连接").setContentText("待连接不会开启麦克风").setOngoing(true).setContentIntent(open).addAction(new Notification.Action.Builder(null,"停止待连接",stop).build()).build();
        try{if(Build.VERSION.SDK_INT>=29)startForeground(2,notification,ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);else startForeground(2,notification);ConnectionRuntime.startRecovery(ownerEpoch);}
        catch(RuntimeException unavailable){ConnectionRuntime.stop(this,"failure");stopSelf();}
        return START_NOT_STICKY;
    }
    @Override public void onDestroy(){ConnectionRuntime.serviceDestroyed(ownerEpoch);super.onDestroy();}
}
