import {z} from 'zod';
import type {Express} from 'express';
import type {ConversationStore} from './store.js';
import {conversationRecoveryLimits as limits} from './conversation-recovery.js';
export const recoverySettingsKey='sumoer.conversation-recovery.settings.v1';
const Settings=z.object({version:z.literal(1),maxStorageMiB:z.number().int().min(64).max(1024),disconnectedGraceSeconds:z.number().int().min(30).max(600),maxTaskSeconds:z.number().int().min(60).max(900),audioRetentionHours:z.number().int().min(1).max(168)}).strict();
export type RecoverySettings=z.infer<typeof Settings>;
function apply(settings:RecoverySettings):void {Object.assign(limits,{maxStorageBytes:settings.maxStorageMiB*1024*1024,disconnectedGraceMs:settings.disconnectedGraceSeconds*1000,maxTaskMs:settings.maxTaskSeconds*1000,audioRetentionMs:settings.audioRetentionHours*60*60*1000});}
export function readRecoverySettings(store:ConversationStore):RecoverySettings {
 const raw=store.getState(recoverySettingsKey);
 const settings=Settings.parse(raw?JSON.parse(raw):{version:1,maxStorageMiB:Math.max(64,Math.min(1024,Math.round(limits.maxStorageBytes/1024/1024))),disconnectedGraceSeconds:Math.max(30,Math.min(600,Math.round(limits.disconnectedGraceMs/1000))),maxTaskSeconds:Math.max(60,Math.min(900,Math.round(limits.maxTaskMs/1000))),audioRetentionHours:Math.max(1,Math.min(168,Math.round(limits.audioRetentionMs/3600000)))});
 apply(settings);return settings;
}
export function saveRecoverySettings(store:ConversationStore,input:unknown):RecoverySettings {
 const settings=Settings.parse(input);store.setState(recoverySettingsKey,JSON.stringify(settings));apply(settings);return settings;
}
export function installRecoverySettingsRoutes(app:Express,store:ConversationStore):void {
 readRecoverySettings(store);
 app.get('/api/conversation-recovery/settings',(_request,response,next)=>{try{response.setHeader('Cache-Control','no-store');response.json(readRecoverySettings(store));}catch(error){next(error);}});
 app.put('/api/conversation-recovery/settings',(request,response,next)=>{try{response.json(saveRecoverySettings(store,request.body));}catch(error){next(error);}});
}
