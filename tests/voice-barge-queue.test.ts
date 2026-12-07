vi.mock('../server/asr-evidence.js',async importOriginal=>({...await importOriginal<typeof import('../server/asr-evidence.js')>(),reviewVoiceRecognition:vi.fn((await import('./fixtures/voice-recognition.js')).clearVoiceReview)}));
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ConversationStore } from "../server/store.js";
import { createServer } from "node:http";
import { once } from "node:events";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../server/ark-speech.js", () => ({
  describeSpeechError: (error: unknown) => error instanceof Error ? error.message : String(error),
  transcribePcm: vi.fn(async () => "用户的新问题"),
  synthesizeSpeechStream: vi.fn(async function* () {
    yield Buffer.from([0, 0, 1, 0]);
  }),
}));

vi.mock("../server/chat.js", () => ({
  openChatStream: vi.fn(),
}));

import { openChatStream } from "../server/chat.js";
import { transcribePcm } from "../server/ark-speech.js";
import { attachVoiceServer } from "../server/voice.js";
import { mergeRecognitionVocabulary } from '../server/asr-context.js';

type WireMessage = Record<string, any>;

async function startHarness() {
  mkdirSync(".runtime/barge-in/backend-fix", { recursive: true });
  const directory = mkdtempSync(".runtime/barge-in/backend-fix/store-");
  const store = new ConversationStore(join(directory, "conversation.sqlite"));
  const releases: Array<ReturnType<typeof vi.fn>> = [];
  const enqueueExplicitMemory = vi.fn();
  const server = createServer();
  const wss = attachVoiceServer({
    server,
    env: {
      SUMOER_TTS_PROVIDER:'doubao', DOUBAO_SPEECH_API_KEY: "speech-key",
      DOUBAO_TTS_SPEAKER: "speaker",
      MIMO_API_KEY: "mimo-key",
    },
    getPersona: () => "persona",
    memory: { recall: vi.fn(async () => ({ facts: [], preferences: [] })) } as any,
    store,
    dreams: {
      holdSession: vi.fn(() => {
        const release = vi.fn();
        releases.push(release);
        return release;
      }),
    } as any,
    explicitMemories: { enqueue: enqueueExplicitMemory } as any,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server has no port");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/voice`);
  const messages: WireMessage[] = [];
  client.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
  await once(client, "open");
  return {
    client,
    messages,
    releases,
    store,
    get turns() { return store.listSessionTurns("session-1"); },
    enqueueExplicitMemory,
    close: async () => {
      if (client.readyState !== WebSocket.CLOSED) {
        client.close();
        await once(client, "close").catch(() => undefined);
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function sendUtterance(client: WebSocket, sessionId = "session-1"): void {
  client.send(JSON.stringify({
    type: "utterance",
    audio: "AQI=",
    sessionId,
    provider: "mimo",
    sleepMode: false,
    contextRounds: 50,
  }));
}

async function waitForWire(
  messages: WireMessage[],
  predicate: (message: WireMessage) => boolean,
): Promise<WireMessage> {
  let match: WireMessage | undefined;
  await vi.waitFor(() => {
    match = messages.find(predicate);
    expect(match).toBeTruthy();
  });
  return match!;
}

afterEach(() => {
  vi.mocked(openChatStream).mockReset();
  vi.restoreAllMocks();
});

describe('ASR context at voice entry points', () => {
  function seed(store: ConversationStore) {
    mergeRecognitionVocabulary(store, {terms:[{word:'小墨',sourceId:'human:test',confirmation:'用户确认小墨'}]});
    store.appendTurn('different-session','user','PRIVATE OTHER');
    store.appendTurn('session-1','user','current topic');
  }
  function expectHints(callIndex: number) {
    const hints = vi.mocked(transcribePcm).mock.calls[callIndex][0].hints;
    expect(hints?.hotwords).toContain('小墨');
    expect(hints?.contextData).toContainEqual({speaker:'user',text:'current topic'});
    expect(JSON.stringify(hints)).not.toContain('PRIVATE OTHER');
  }
  it('uses hints for normal and interruption preview without rewriting the returned ASR', async () => {
    vi.mocked(transcribePcm).mockReset().mockResolvedValueOnce('小莫在冥界').mockResolvedValueOnce('小莫仍在冥界');
    vi.mocked(openChatStream).mockImplementation(async()=>({provider:'mimo',metadata:{sources:[]},deltas:(async function*(){yield '回答。';})()}));
    const h=await startHarness();
    try {
      seed(h.store); sendUtterance(h.client);
      const original=await waitForWire(h.messages,m=>m.type==='response_end');
      expectHints(0);
      expect(h.turns.some(t=>t.role==='user'&&t.content==='小莫在冥界')).toBe(true);
      candidate(h,original.responseId,'hint-preview');
      await waitForWire(h.messages,m=>m.type==='interruption_result'&&m.utteranceId==='hint-preview'&&m.confirmed);
      expectHints(1);
      expect(h.messages.some(m=>m.type==='transcript'&&m.text==='小莫在冥界')).toBe(true);
    } finally {await h.close();}
  });
  it('uses the same scoped hints for speech during a pending search', async () => {
    vi.mocked(transcribePcm).mockReset().mockResolvedValueOnce('帮我搜索这个问题').mockResolvedValueOnce('查好了吗');
    let release!:()=>void;
    const pending=new Promise<void>(resolve=>{release=resolve;});
    vi.mocked(openChatStream).mockImplementation(async input=>{
      input.onSearchPhase?.('search_quick','test-search');
      return {provider:'mimo',metadata:{sources:[]},deltas:(async function*(){await pending; yield '结果。';})()};
    });
    const h=await startHarness();
    try {
      seed(h.store);sendUtterance(h.client);
      await waitForWire(h.messages,m=>m.stage==='search_quick');
      sendUtterance(h.client);
      await vi.waitFor(()=>expect(vi.mocked(transcribePcm)).toHaveBeenCalledTimes(2));
      expectHints(1);
      release();
      await waitForWire(h.messages,m=>m.type==='response_end');
    } finally {release();await h.close();}
  });
});
describe("independent interruption turns", () => {
 it("preserves the second already-submitted human utterance when the first commits", async () => {
  vi.mocked(transcribePcm).mockReset().mockResolvedValueOnce("原问题");
  vi.mocked(openChatStream).mockImplementation(async()=>({provider:"mimo",metadata:{sources:[]},deltas:(async function*(){yield "回答。";})()}));
  const h=await startHarness();
  try {
   sendUtterance(h.client);
   const old=await waitForWire(h.messages,m=>m.type==="response_end");
   vi.mocked(transcribePcm).mockResolvedValueOnce("第一句话");
   const sendCandidate=(id:string)=>h.client.send(JSON.stringify({type:"utterance",audio:"AQI=",sessionId:"session-1",utteranceId:id,interruptionResponseId:old.responseId,finalize:true}));
   sendCandidate("u1");
   await waitForWire(h.messages,m=>m.type==="interruption_result"&&m.utteranceId==="u1"&&m.confirmed);
   let finish!:(text:string)=>void;
   let secondSignal!:AbortSignal;
   vi.mocked(transcribePcm).mockImplementationOnce(input=>{secondSignal=input.signal!;return new Promise(resolve=>{finish=resolve;});});
   sendCandidate("u2");
   await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
   h.client.send(JSON.stringify({type:"interruption_commit",responseId:old.responseId,utteranceId:"u1"}));
   await waitForWire(h.messages,m=>m.type==="interrupted");
   finish("第二句话不能丢");
   const next=await waitForWire(h.messages,m=>m.type==="response_end"&&m.responseId!==old.responseId);
   h.client.send(JSON.stringify({type:"playback_complete",responseId:next.responseId}));
   await new Promise(resolve=>setTimeout(resolve,100));
   expect(secondSignal.aborted).toBe(false);
   expect(h.turns.some(t=>t.role==="user"&&t.content==="第二句话不能丢")).toBe(true);
  } finally {await h.close();}
 });
});

function packet(h: Awaited<ReturnType<typeof startHarness>>, value: Record<string, unknown>) {
  h.client.send(JSON.stringify(value));
}
function candidate(h: Awaited<ReturnType<typeof startHarness>>, responseId: string, utteranceId: string, extra = {}) {
  packet(h, { type: "utterance", audio: "AQI=", sessionId: "session-1", interruptionResponseId: responseId, utteranceId, finalize: true, ...extra });
}
async function setup() {
  vi.mocked(transcribePcm).mockReset().mockResolvedValueOnce("原问题");
  vi.mocked(openChatStream).mockImplementation(async () => ({ provider: "mimo", metadata: { sources: [] }, deltas: (async function* () { yield "回答。"; })() }));
  const h = await startHarness();
  sendUtterance(h.client);
  const old = await waitForWire(h.messages, m => m.type === "response_end");
  vi.mocked(transcribePcm).mockResolvedValueOnce("第一句话");
  candidate(h, old.responseId, "u1");
  await waitForWire(h.messages, m => m.type === "interruption_result" && m.utteranceId === "u1" && m.confirmed);
  return { h, old };
}
async function commitFirst(h: Awaited<ReturnType<typeof startHarness>>, old: WireMessage) {
  packet(h, { type: "interruption_commit", responseId: old.responseId, utteranceId: "u1" });
  return waitForWire(h.messages, m => m.type === "response_end" && m.responseId !== old.responseId);
}
async function complete(h: Awaited<ReturnType<typeof startHarness>>, response: WireMessage) {
  packet(h, { type: "playback_complete", responseId: response.responseId });
  await waitForWire(h.messages, m => m.type === "transcript" && m.role === "assistant" && m.final && m.responseId === response.responseId);
}

describe("committed interruption speech queue with real store", () => {
  it("keeps submission order for four sentences despite out-of-order ASR and ignores duplicate commit/abandon of admitted speech", async () => {
    const { h, old } = await setup();
    try {
      let finishSecond!: (value: string) => void;
      vi.mocked(transcribePcm).mockImplementationOnce(() => new Promise(resolve => { finishSecond = resolve; }));
      candidate(h, old.responseId, "u2");
      await vi.waitFor(() => expect(finishSecond).toBeTypeOf("function"));
      vi.mocked(transcribePcm).mockResolvedValueOnce("第三句话").mockResolvedValueOnce("第四句话");
      candidate(h, old.responseId, "u3");
      candidate(h, old.responseId, "u4");
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(h.messages.some(m => m.type === "interruption_result" && m.utteranceId === "u4" && m.confirmed)).toBe(false);
      const first = await commitFirst(h, old);
      packet(h, { type: "interruption_commit", responseId: old.responseId, utteranceId: "u1" });
      packet(h, { type: "interruption_commit", responseId: old.responseId, utteranceId: "u3" });
      packet(h, { type: "interruption_abandon", responseId: old.responseId, utteranceId: "u3" });
      await complete(h, first);
      expect(h.turns.filter(t => t.role === "user").map(t => t.content)).toEqual(["原问题", "第一句话"]);
      finishSecond("第二句话");
      for (let index = 2; index <= 4; index++) {
        const response = await waitForWire(h.messages, m => m.type === "response_end" && h.messages.filter(v => v.type === "response_end").indexOf(m) === index);
        await complete(h, response);
      }
      expect(h.turns.filter(t => t.role === "user").map(t => t.content)).toEqual(["原问题", "第一句话", "第二句话", "第三句话", "第四句话"]);
      expect(h.turns.filter(t => t.role === "assistant")).toHaveLength(5);
      expect(h.turns.find(t => t.role === "assistant")?.playback?.interrupted).toBe(true);
      expect(h.messages.filter(m => m.type === "interrupted")).toHaveLength(1);
    } finally { await h.close(); }
  });

  it("retains unfinished PCM fragments, merges once at finalize, and never interrupts the new reply on late ASR", async () => {
    const { h, old } = await setup();
    try {
      candidate(h, old.responseId, "u2", { finalize: false, audio: "AQI=" });
      const first = await commitFirst(h, old);
      let finish!: (value: string) => void;
      vi.mocked(transcribePcm).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      candidate(h, old.responseId, "u2", { append: true, finalize: false, audio: "AwQ=" });
      packet(h, { type: "utterance_finalize", sessionId: "session-1", utteranceId: "u2" });
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      const input = vi.mocked(transcribePcm).mock.calls.at(-1)![0];
      expect(input.pcm).toEqual(Buffer.from([1, 2, 3, 4]));
      finish("完整第二句话");
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(h.messages.filter(m => m.type === "interrupted")).toHaveLength(1);
      expect(h.turns.filter(t => t.role === "user")).toHaveLength(2);
      await complete(h, first);
      const second = await waitForWire(h.messages, m => m.type === "response_end" && m.responseId !== old.responseId && m.responseId !== first.responseId);
      await complete(h, second);
      candidate(h, old.responseId, "u2");
      packet(h, { type: "utterance_finalize", sessionId: "session-1", utteranceId: "u2" });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(vi.mocked(transcribePcm)).toHaveBeenCalledTimes(3);
      expect(h.turns.filter(t => t.role === "user").map(t => t.content)).toEqual(["原问题", "第一句话", "完整第二句话"]);
    } finally { await h.close(); }
  });

  it.each(["abandon", "interrupt", "close", "ended"])("does not retain pending ASR after explicit %s", async terminal => {
    const { h, old } = await setup();
    try {
      let finish!: (value: string) => void;
      let signal!: AbortSignal;
      vi.mocked(transcribePcm).mockImplementationOnce(input => { signal = input.signal!; return new Promise(resolve => { finish = resolve; }); });
      candidate(h, old.responseId, "u2");
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      const first = await commitFirst(h, old);
      if (terminal === "abandon") packet(h, { type: "interruption_abandon", responseId: old.responseId, utteranceId: "u2" });
      if (terminal === "interrupt") packet(h, { type: "interrupt", responseId: first.responseId });
      if (terminal === "close") { h.client.close(); await once(h.client, "close"); }
      if (terminal === "ended") h.store.endSession("session-1", "manual");
      if (terminal !== "ended") await vi.waitFor(() => expect(signal.aborted).toBe(true));
      finish("必须丢弃的终态语句");
      if (terminal === "abandon" || terminal === "ended") await complete(h, first);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(h.turns.filter(t => t.role === "user").map(t => t.content)).toEqual(["原问题", "第一句话"]);
    } finally { await h.close(); }
  });
});

describe("interruption queue ordering and cancellation edges", () => {
  it("waits for u1 when u2 ASR completes first and consumes each submitted turn once", async () => {
    vi.mocked(transcribePcm).mockReset().mockResolvedValueOnce("原问题");
    vi.mocked(openChatStream).mockImplementation(async () => ({ provider: "mimo", metadata: { sources: [] }, deltas: (async function* () { yield "回答。"; })() }));
    const h = await startHarness();
    try {
      sendUtterance(h.client);
      const old = await waitForWire(h.messages, m => m.type === "response_end");
      let finishFirst!: (value: string) => void;
      vi.mocked(transcribePcm).mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; })).mockResolvedValueOnce("第二句话");
      candidate(h, old.responseId, "u1");
      candidate(h, old.responseId, "u2");
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(h.messages.some(m => m.type === "interruption_result" && m.utteranceId === "u2" && m.confirmed)).toBe(false);
      finishFirst("第一句话");
      await waitForWire(h.messages, m => m.type === "interruption_result" && m.utteranceId === "u1" && m.confirmed);
      const first = await commitFirst(h, old);
      await complete(h, first);
      const second = await waitForWire(h.messages, m => m.type === "response_end" && m.responseId !== old.responseId && m.responseId !== first.responseId);
      await complete(h, second);
      expect(h.turns.filter(t => t.role === "user").map(t => t.content)).toEqual(["原问题", "第一句话", "第二句话"]);
      expect(vi.mocked(openChatStream)).toHaveBeenCalledTimes(3);
    } finally { await h.close(); }
  });

  it("does not overtake an earlier unfinalized sentence and explicit abandon releases that reservation", async () => {
    const { h, old } = await setup();
    try {
      candidate(h, old.responseId, "u2", { finalize: false });
      vi.mocked(transcribePcm).mockResolvedValueOnce("第三句话");
      candidate(h, old.responseId, "u3");
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(h.messages.some(m => m.type === "interruption_result" && m.utteranceId === "u3" && m.confirmed)).toBe(false);
      const first = await commitFirst(h, old);
      await complete(h, first);
      expect(h.turns.filter(t => t.role === "user")).toHaveLength(2);
      packet(h, { type: "interruption_abandon", responseId: old.responseId, utteranceId: "u2" });
      const third = await waitForWire(h.messages, m => m.type === "response_end" && m.responseId !== old.responseId && m.responseId !== first.responseId);
      await complete(h, third);
      packet(h, { type: "utterance_finalize", sessionId: "session-1", utteranceId: "u2" });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(vi.mocked(transcribePcm)).toHaveBeenCalledTimes(3);
      expect(h.turns.filter(t => t.role === "user").map(t => t.content)).toEqual(["原问题", "第一句话", "第三句话"]);
    } finally { await h.close(); }
  });

  it.each(["interrupt", "ended", "close"])("drops recognized deferred speech on %s", async terminal => {
    const { h, old } = await setup();
    try {
      vi.mocked(transcribePcm).mockResolvedValueOnce("不得处理的第二句");
      candidate(h, old.responseId, "u2");
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(h.messages.some(m => m.type === "interruption_result" && m.utteranceId === "u2" && m.confirmed)).toBe(false);
      const first = await commitFirst(h, old);
      if (terminal === "interrupt") packet(h, { type: "interrupt", responseId: first.responseId });
      if (terminal === "ended") { h.store.endSession("session-1", "manual"); await complete(h, first); }
      if (terminal === "close") { h.client.close(); await once(h.client, "close"); }
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(h.turns.filter(t => t.role === "user").map(t => t.content)).toEqual(["原问题", "第一句话"]);
    } finally { await h.close(); }
  });
});

describe("retained speech validity", () => {
  it("unblocks later speech when earlier retained ASR has no speech and rejects newly invented old-response identities", async () => {
    const { h, old } = await setup();
    try {
      let finish!: (value: string) => void;
      vi.mocked(transcribePcm).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce("第三句话");
      candidate(h, old.responseId, "u2");
      candidate(h, old.responseId, "u3");
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(h.messages.some(m => m.type === "interruption_result" && m.utteranceId === "u3" && m.confirmed)).toBe(false);
      const first = await commitFirst(h, old);
      await complete(h, first);
      finish("...");
      await waitForWire(h.messages, m => m.type === "interruption_result" && m.utteranceId === "u2" && m.reason === "no_speech");
      const third = await waitForWire(h.messages, m => m.type === "response_end" && m.responseId !== old.responseId && m.responseId !== first.responseId);
      await complete(h, third);
      candidate(h, old.responseId, "never-submitted-before-commit");
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(vi.mocked(transcribePcm)).toHaveBeenCalledTimes(4);
      expect(h.turns.filter(t => t.role === "user").map(t => t.content)).toEqual(["原问题", "第一句话", "第三句话"]);
      expect(h.messages.some(m => m.type === "interruption_result" && m.reason === "response_completed")).toBe(false);
    } finally { await h.close(); }
  });
});


describe("real client interruption confirmation order", () => {
  it.each(["speech", "no_speech", "failure", "abandon"])("automatically commits only the earliest valid submission after %s", async outcome => {
    vi.mocked(transcribePcm).mockReset().mockResolvedValueOnce("原问题");
    vi.mocked(openChatStream).mockImplementation(async () => ({ provider: "mimo", metadata: { sources: [] }, deltas: (async function* () { yield "回答。"; })() }));
    const h = await startHarness();
    try {
      sendUtterance(h.client);
      const old = await waitForWire(h.messages, m => m.type === "response_end");
      let finish!: (value: string) => void;
      let fail!: (error: Error) => void;
      vi.mocked(transcribePcm).mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; })).mockResolvedValueOnce("第二句话");
      const confirmed: string[] = [];
      h.client.on("message", raw => {
        const message = JSON.parse(raw.toString());
        if (message.type === "interruption_result" && message.confirmed) {
          confirmed.push(message.utteranceId);
          packet(h, { type: "interruption_commit", responseId: message.responseId, utteranceId: message.utteranceId });
        }
      });
      candidate(h, old.responseId, "u1");
      candidate(h, old.responseId, "u2");
      await vi.waitFor(() => expect(vi.mocked(transcribePcm)).toHaveBeenCalledTimes(3));
      await new Promise(resolve => setTimeout(resolve, 30));
      // A forged early commit of the recognized but unconfirmed u2 must be ignored.
      packet(h, { type: "interruption_commit", responseId: old.responseId, utteranceId: "u2" });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(confirmed).toEqual([]);
      expect(h.turns.filter(t => t.role === "user").map(t => t.content)).toEqual(["原问题"]);
      if (outcome === "speech") finish("第一句话");
      if (outcome === "no_speech") finish("...");
      if (outcome === "failure") fail(new Error("ASR failed"));
      if (outcome === "abandon") {
        packet(h, { type: "interruption_abandon", responseId: old.responseId, utteranceId: "u1" });
        await waitForWire(h.messages, m => m.type === "interruption_result" && m.utteranceId === "u2" && m.confirmed);
        finish("不得迟到复活");
      }
      const first = await waitForWire(h.messages, m => m.type === "response_end" && m.responseId !== old.responseId);
      await complete(h, first);
      if (outcome === "speech") {
        const second = await waitForWire(h.messages, m => m.type === "response_end" && m.responseId !== old.responseId && m.responseId !== first.responseId);
        await complete(h, second);
      }
      expect(confirmed).toEqual([outcome === "speech" ? "u1" : "u2"]);
      expect(h.turns.filter(t => t.role === "user").map(t => t.content)).toEqual(outcome === "speech" ? ["原问题", "第一句话", "第二句话"] : ["原问题", "第二句话"]);
      expect(h.messages.filter(m => m.type === "interrupted")).toHaveLength(1);
      expect(h.turns.find(t => t.role === "assistant")?.playback?.interrupted).toBe(true);
    } finally { await h.close(); }
  });
});
