package com.severin.sumoer.voice;
/** Monotonic-clock budgets; a successful handshake alone does not reset failures. */
final class CallRecoveryPolicy {
 private long openedAt=-1, captureWindow=-1; private int failures,restarts; private long windowMs=120000,disconnectedAt=-1;
 void setWindow(long value){windowMs=Math.max(30000,Math.min(600000,value));} private boolean closed;
 void opened(long now){openedAt=now;}
 long disconnected(long now){
  if(closed)return -1;
  if(openedAt>=0 && now-openedAt>=30000){failures=0;disconnectedAt=-1;}
  if(disconnectedAt<0)disconnectedAt=now;
  openedAt=-1;if(now-disconnectedAt>=windowMs)return -1;
  failures++;return Math.min(10000,1000L << Math.min(failures-1,3));
 }
 boolean recoverCapture(long now){
  if(closed)return false;
  if(captureWindow<0 || now-captureWindow>=30000){captureWindow=now;restarts=0;}
  return ++restarts<=3;
 }
 boolean expired(long now){return disconnectedAt>=0 && now-disconnectedAt>=windowMs;}
 void close(){closed=true;}
}
