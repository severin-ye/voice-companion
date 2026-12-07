import { afterEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
const receipts = vi.hoisted(() => ({ starts: [] as any[], finishes: [] as any[], fail: false }));
vi.mock('../server/usage.js', () => ({ startUsageCall: (input: unknown) => { receipts.starts.push(input); return { finish: (r: unknown) => { receipts.finishes.push(r); if(receipts.fail)throw Error('receipt unavailable'); } }; }, usageErrorCode: () => 'request_failed' }));
import { ConversationStore } from '../server/store.js';
import { buildSessionAsrHints, readRecognitionVocabulary } from '../server/asr-context.js';
import { startStreamingRecognition } from '../server/voice/streaming-asr.js';

const servers: WebSocketServer[] = [];
it('refuses unsupported URL protocols before creating a usage reservation', () => {
  expect(()=>startStreamingRecognition({apiKey:'fixture',url:'ftp://fixture'})).toThrow('ws');
  expect(receipts.starts).toHaveLength(0);
});
afterEach(async () => {
  for (const server of servers.splice(0)) { for (const socket of server.clients) socket.terminate(); await new Promise<void>(r => server.close(() => r())); }
  receipts.starts.length = receipts.finishes.length = 0;
  receipts.fail=false;
});
function reply(text: string, last = false) {
  const payload = Buffer.from(JSON.stringify({result:{text}}));
  const frame = Buffer.alloc(8 + payload.length);
  frame.set([0x11, last ? 0x92 : 0x90, 0x10, 0]);
  frame.writeUInt32BE(payload.length, 4); payload.copy(frame, 8); return frame;
}
async function server() {
  const wss = new WebSocketServer({host:'127.0.0.1',port:0}); servers.push(wss); await once(wss,'listening');
  return {wss,url:`ws://127.0.0.1:${(wss.address() as {port:number}).port}`};
}

it('settles recognition with an error when usage persistence fails',async()=>{
  const {wss,url}=await server(); wss.on('connection',ws=>ws.close()); receipts.fail=true;
  const stream=startStreamingRecognition({apiKey:'fixture',url});
  await expect(stream.result).rejects.toThrow('receipt unavailable');
});

it('uploads PCM before end, sends final once, replaces revised transcript, meters only sent audio', async () => {
  const {wss,url} = await server(); const seen: Buffer[] = []; let finals = 0;
  wss.on('connection', ws => ws.on('message', raw => {
    const frame = raw as Buffer;
    if (frame[1] >> 4 === 1) { ws.send(reply('')); return; }
    const audio = gunzipSync(frame.subarray(12));
    if (audio.length) { seen.push(audio); ws.send(reply('猫叫李子')); }
    if (frame[1] & 2) { finals++; ws.send(reply('猫叫栗子。',true)); }
  }));
  const stream = startStreamingRecognition({apiKey:'fixture',url});
  stream.write(Buffer.alloc(640,1));
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  expect(finals).toBe(0);
  stream.write(Buffer.alloc(320,2)); stream.end(); stream.end();
  await expect(stream.result).resolves.toBe('猫叫栗子。');
  expect(Buffer.concat(seen)).toEqual(Buffer.concat([Buffer.alloc(640,1),Buffer.alloc(320,2)]));
  expect(finals).toBe(1); expect(receipts.finishes).toHaveLength(1);
  expect(receipts.finishes[0]).toMatchObject({status:'success',usage:{inputAudioMs:30}});
});

it('cancels a pending stream and retains usage without a successful final', async () => {
  const {wss,url} = await server(); let uploaded = false;
  wss.on('connection',ws=>ws.on('message',raw=>{if((raw as Buffer)[1]>>4===1)ws.send(reply(''));else uploaded=true;}));
  const stream=startStreamingRecognition({apiKey:'fixture',url}); stream.write(Buffer.alloc(640));
  await vi.waitFor(()=>expect(uploaded).toBe(true)); stream.cancel();
  await expect(stream.result).rejects.toMatchObject({name:'AbortError'});
  expect(receipts.finishes[0]).toMatchObject({status:'cancelled',usage:{inputAudioMs:20}});
});

it('rejects a provider close rather than silently retranscribing or returning a partial', async () => {
  const {wss,url}=await server(); wss.on('connection',ws=>ws.close());
  const stream=startStreamingRecognition({apiKey:'fixture',url}); stream.write(Buffer.alloc(2)); stream.end();
  await expect(stream.result).rejects.toThrow(); expect(receipts.starts).toHaveLength(1);
  expect(receipts.finishes[0].status).toBe('error');
});

it('rejects invalid audio and provider completion before finalize', async () => {
  const {wss,url}=await server(); wss.on('connection',ws=>ws.on('message',()=>ws.send(reply('过早',true))));
  const stream=startStreamingRecognition({apiKey:'fixture',url}); stream.write(Buffer.alloc(2));
  await expect(stream.result).rejects.toThrow('输入结束前');
  const invalid=startStreamingRecognition({apiKey:'fixture',url}); invalid.write(Buffer.alloc(3));
  await expect(invalid.result).rejects.toThrow('语音数据无效');
});

it('sends current correction hints on each new recognition stream without persisting an alias', async () => {
 const {wss,url}=await server(); const requests:any[]=[]; let connections=0;
 wss.on('connection',ws=>{connections++;ws.on('message',raw=>{
  const frame=raw as Buffer;
  if(frame[1]>>4===1){requests.push(JSON.parse(gunzipSync(frame.subarray(12)).toString()).request);ws.send(reply(''));}
  else if(frame[1]&2)ws.send(reply('原始转写不替换。',true));
 });});
 const store=new ConversationStore(':memory:');
 try {
  store.appendTurn('s','user','项目叫松湾镇。');
  const original=store.listSessionTurns('s')[0].content;
  const recognize=async()=>{const stream=startStreamingRecognition({apiKey:'fixture',url,hints:buildSessionAsrHints(store,'s')});stream.write(Buffer.alloc(2));stream.end();await expect(stream.result).resolves.toBe('原始转写不替换。');};
  await recognize();
  store.appendTurn('s','user','我说的是松汀镇，不是松湾镇。');
  store.appendTurn('s','assistant','旧话题解释。'.repeat(60));
  await recognize();
  const first=JSON.parse(requests[0].corpus.context),second=JSON.parse(requests[1].corpus.context);
  expect(first.hotwords[0]).toEqual({word:'松湾镇'});
  expect(second.hotwords[0]).toEqual({word:'松汀镇'});
  expect(second.context_data).toContainEqual({speaker:'user',text:'我说的是松汀镇，不是松湾镇。'});
  expect(second.confirmedWords).toBeUndefined();expect(second.topicSources).toBeUndefined();
  expect(connections).toBe(2);expect(readRecognitionVocabulary(store)).toEqual([]);
  expect(store.listSessionTurns('s')[0].content).toBe(original);
 } finally {store.close();}
});
