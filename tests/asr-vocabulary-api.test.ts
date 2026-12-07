import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import express from 'express';
import {expect,it} from 'vitest';
import {ConversationStore} from '../server/store.js';
import {createAccessPolicy,installAccess} from '../server/access.js';
import {installRecognitionVocabularyRoutes,RECOGNITION_VOCABULARY_KEY} from '../server/asr-context.js';

it('protects maintenance with pairing auth and reports corrupt state without overwriting it',async()=>{
  const app=express(),server=createServer(app),store=new ConversationStore(':memory:');
  const token='test-recognition-auth-token-0000000000';
  const policy=createAccessPolicy(token,0,{});
  app.use(express.json());installAccess(app,policy,token);installRecognitionVocabularyRoutes(app,store);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  policy.bindPort((server.address() as AddressInfo).port);
  const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/speech-recognition/terms`;
  const headers={'X-Sumoer-Access':token,'Content-Type':'application/json'};
  const body=JSON.stringify({terms:[{word:'石人大运河',sourceId:'human-confirmation:test',confirmation:'用户明确确认了正确拼写'}]});
  try {
    expect((await fetch(base)).status).toBe(401);
    expect((await fetch(base,{method:'POST',headers:{'Content-Type':'application/json'},body})).status).toBe(401);
    expect(store.getState(RECOGNITION_VOCABULARY_KEY)).toBeUndefined();
    expect((await fetch(base,{method:'POST',headers,body})).status).toBe(200);
    const revision=store.memoryBackupRevision();
    expect((await fetch(base,{method:'POST',headers,body})).status).toBe(200);
    expect(store.memoryBackupRevision()).toBe(revision);
    const read=await fetch(base,{headers});
    expect((await read.json()).terms[0].word).toBe('石人大运河');
    expect((await fetch(base,{method:'POST',headers,body:'{"terms":[],"autoConfirm":true}'})).status).toBe(400);
    store.setState(RECOGNITION_VOCABULARY_KEY,'corrupt-state');
    expect((await fetch(base,{headers})).status).toBe(409);
    const corrupt=await fetch(base,{method:'POST',headers,body});
    expect(corrupt.status).toBe(409);
    expect(await corrupt.text()).not.toContain('corrupt-state');
    expect(store.getState(RECOGNITION_VOCABULARY_KEY)).toBe('corrupt-state');
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();}
});
