import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ConversationStore} from '../server/store.js';
import {readRecoverySettings,saveRecoverySettings} from '../server/conversation-recovery-settings.js';
import {conversationRecoveryLimits} from '../server/conversation-recovery.js';
const cleanups:Array<()=>void>=[];afterEach(()=>{for(const fn of cleanups.splice(0).reverse())fn();});
it('persists all four bounded settings through SQLite reopen and applies runtime values',()=>{
 const dir=mkdtempSync(join(tmpdir(),'sumoer-recovery-settings-'));cleanups.push(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'state.db');let store=new ConversationStore(path);
 const settings={version:1 as const,maxStorageMiB:128,disconnectedGraceSeconds:90,maxTaskSeconds:180,audioRetentionHours:24};saveRecoverySettings(store,settings);store.close();store=new ConversationStore(path);cleanups.push(()=>store.close());
 expect(readRecoverySettings(store)).toEqual(settings);expect(conversationRecoveryLimits.maxStorageBytes).toBe(128*1024*1024);expect(conversationRecoveryLimits.disconnectedGraceMs).toBe(90_000);expect(conversationRecoveryLimits.maxTaskMs).toBe(180_000);expect(conversationRecoveryLimits.audioRetentionMs).toBe(86_400_000);
});
it.each([{maxStorageMiB:63},{maxStorageMiB:1025},{disconnectedGraceSeconds:29},{disconnectedGraceSeconds:601},{maxTaskSeconds:59},{maxTaskSeconds:901},{audioRetentionHours:0},{audioRetentionHours:169}])('rejects invalid settings without modifying saved content: %j',patch=>{
 const dir=mkdtempSync(join(tmpdir(),'sumoer-recovery-settings-'));cleanups.push(()=>rmSync(dir,{recursive:true,force:true}));const store=new ConversationStore(join(dir,'state.db'));cleanups.push(()=>store.close());const before=readRecoverySettings(store);
 expect(()=>saveRecoverySettings(store,{...before,...patch})).toThrow();expect(readRecoverySettings(store)).toEqual(before);
});
it('audio expiry preserves acknowledged but unrecognized input, pending inbox and original text attempts',()=>{
 const dir=mkdtempSync(join(tmpdir(),'sumoer-recovery-retention-'));cleanups.push(()=>rmSync(dir,{recursive:true,force:true}));const store=new ConversationStore(join(dir,'state.db'));cleanups.push(()=>store.close());
 const now=Date.now();vi.useFakeTimers();
 try{
  vi.setSystemTime(now-48*3600000);store.endSession('ended','manual');
  store.recoveryPut('voice.input','pcm','ended',{type:'utterance',audio:'AAA='});store.recoveryPut('voice.inbox','pcm','ended',{status:'pending',message:{type:'utterance',audio:'AAA='}});
  store.recoveryPut('voice.event','text','ended',{type:'transcript',text:'原文'});store.recoveryPut('voice.attempt','attempt','ended',{preservedText:'原文'});store.recoveryPut('voice.event','audio','ended',{type:'audio',audio:'AAA='});
  vi.setSystemTime(now);store.recoveryPrune(3600000);
  expect(store.recoveryGet('voice.event','audio')).toBeUndefined();expect(store.recoveryGet('voice.input','pcm')).toBeDefined();expect(store.recoveryGet('voice.inbox','pcm')).toBeDefined();expect(store.recoveryGet('voice.event','text')).toBeDefined();expect(store.recoveryGet('voice.attempt','attempt')).toBeDefined();
 }finally{vi.useRealTimers();}
});
