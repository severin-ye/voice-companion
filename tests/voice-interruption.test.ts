vi.mock('../server/asr-evidence.js',async importOriginal=>({...await importOriginal<typeof import('../server/asr-evidence.js')>(),reviewVoiceRecognition:vi.fn((await import('./fixtures/voice-recognition.js')).clearVoiceReview)}));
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
vi.mock('../server/breeze-speech.js',()=>({synthesizeBreezeSpeechStream:vi.fn(async function*(){yield Buffer.from([0,0,1,0]);})}));
import {synthesizeBreezeSpeechStream} from '../server/breeze-speech.js';
vi.mock('../server/cosyvoice-speech.js',()=>({synthesizeCosyVoiceSpeechStream:vi.fn(async function*(){yield Buffer.from([0,0,1,0]);})}));
import {synthesizeCosyVoiceSpeechStream} from '../server/cosyvoice-speech.js';

import { openChatStream } from "../server/chat.js";
import { synthesizeSpeechStream, transcribePcm } from "../server/ark-speech.js";
import { attachVoiceServer } from "../server/voice.js";

type WireMessage = Record<string, any>;

async function startHarness(lastSessionEndedAt?: string,ttsEnv:Record<string,string>={}) {
  const turns: Array<{ role: string; content: string; playback?: Record<string, unknown> }> = [];
  const segmentsByContent = new Map<string, unknown>();
  const releases: Array<ReturnType<typeof vi.fn>> = [];
  const enqueueExplicitMemory = vi.fn();
  const saveTurnLatency = vi.fn();
  const diagnosticState = new Map<string,string>();
  const server = createServer();
  const wss = attachVoiceServer({
    server,
    env: {
      SUMOER_TTS_PROVIDER:'doubao', DOUBAO_SPEECH_API_KEY: "speech-key",
      DOUBAO_TTS_SPEAKER: "speaker",
      MIMO_API_KEY: "mimo-key",
      ...ttsEnv,
    },
    getPersona: () => "persona",
    memory: { recall: vi.fn(async () => ({ facts: [], preferences: [] })) } as any,
    store: {
      getState:(key:string)=>diagnosticState.get(key),
      setState:(key:string,value:string)=>diagnosticState.set(key,value),
      listSessionTurns: vi.fn(() => turns.map((turn) => ({ ...turn }))),
      getLastSessionEndedAt: vi.fn(() => lastSessionEndedAt),
      listContextTurns: vi.fn(() => turns.map((turn) => ({
        role: turn.role,
        content: turn.content,
        playback: turn.playback,
        segments: segmentsByContent.get(turn.content),
      }))),
      appendVoiceTurn: vi.fn((_s:string,content:string)=>{turns.push({role:'user',content});return true;}),
      appendTurn: vi.fn((_sessionId: string, role: string, content: string, _segments?: unknown, playback?: Record<string, unknown>) => {
        if (_segments) segmentsByContent.set(content, _segments);
        turns.push(playback ? { role, content, playback } : { role, content });
      }),
      saveTurnLatency,
      updateTurnLatencyClient: vi.fn(),
    } as any,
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
    diagnostics:()=>JSON.parse(diagnosticState.get('sumoer.call-diagnostics.v1')||'[]') as WireMessage[],
    releases,
    turns,
    enqueueExplicitMemory,
    saveTurnLatency,
    close: async () => {
      if (client.readyState !== WebSocket.CLOSED) {
        client.close();
        await once(client, "close").catch(() => undefined);
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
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

function sendGreeting(client: WebSocket): void {
  client.send(JSON.stringify({
    type: "greeting",
    sessionId: "session-1",
    provider: "mimo",
    sleepMode: false,
    contextRounds: 50,
    now: "2026-09-01T20:32:00+09:00",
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

describe("voice interruption lifecycle", () => {
  it.each(['buffered', 'recognized'])('retains %s user speech when the interrupted TTS fails before commit', async mode => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(openChatStream).mockImplementation(async () => ({provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){yield '旧回答还没有说完。';})()}));
    vi.mocked(synthesizeSpeechStream).mockImplementationOnce(async function* () {
      yield Buffer.alloc(48000);
      await gate;
      throw new Error('mid-reply TTS failure');
    });
    const h = await startHarness();
    try {
      sendUtterance(h.client);
      const audio = await waitForWire(h.messages, m => m.type === 'audio');
      h.client.send(JSON.stringify({type:'utterance',sessionId:'session-1',provider:'mimo',sleepMode:false,contextRounds:50,
        utteranceId:'speech-at-failure',interruptionResponseId:audio.responseId,audio:'AQI=',finalize:mode === 'recognized'}));
      if (mode === 'recognized') await waitForWire(h.messages, m => m.type === 'interruption_result' && m.confirmed);
      else await new Promise(resolve => setTimeout(resolve, 30));
      release();
      await waitForWire(h.messages, m => m.type === 'error' && m.responseId === audio.responseId);
      if (mode === 'buffered') h.client.send(JSON.stringify({type:'utterance_finalize',sessionId:'session-1',utteranceId:'speech-at-failure'}));
      await waitForWire(h.messages, m => m.type === 'response_end' && m.responseId !== audio.responseId);
      expect(h.turns.filter(t => t.role === 'user')).toHaveLength(2);
    } finally { release(); await h.close(); }
  });
  it("preserves the heard prefix after a mid-reply TTS failure and accepts the next turn", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(openChatStream).mockImplementation(async () => ({provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){yield '这是一段尚未完整说完的回答。';})()}));
    vi.mocked(synthesizeSpeechStream).mockImplementationOnce(async function* () {
      yield Buffer.alloc(48000);
      await gate;
      throw new Error('mid-reply TTS failure');
    });
    const h = await startHarness();
    try {
      sendUtterance(h.client);
      const audio = await waitForWire(h.messages, m => m.type === 'audio');
      h.client.send(JSON.stringify({type:'playback_progress',responseId:audio.responseId,sequence:audio.sequence,playedBytes:24000}));
      await new Promise(resolve => setTimeout(resolve, 30));
      release();
      await waitForWire(h.messages, m => m.type === 'error' && m.responseId === audio.responseId);
      expect(h.turns.find(t => t.role === 'assistant')).toMatchObject({
        content:'这是一段尚未完整说完的回答。',
        playback:{interrupted:true,incomplete:true,spokenPrefix:expect.any(String)},
      });
      sendUtterance(h.client);
      const next = await waitForWire(h.messages, m => m.type === 'response_end' && m.responseId !== audio.responseId);
      expect(next.responseId).not.toBe(audio.responseId);
    } finally { release(); await h.close(); }
  });
  it.each(['utterance','greeting'])('routes %s through Long Feifei and retains the existing ASR path',async(type)=>{
    vi.mocked(openChatStream).mockResolvedValue({provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){yield '你好，我们慢慢聊。';})()});
    vi.mocked(synthesizeCosyVoiceSpeechStream).mockClear();vi.mocked(synthesizeBreezeSpeechStream).mockClear();vi.mocked(synthesizeSpeechStream).mockClear();vi.mocked(transcribePcm).mockClear();
    const h=await startHarness(undefined,{SUMOER_TTS_PROVIDER:'cosyvoice',COSYVOICE_API_KEY:'cosyvoice-test'});
    try{
      if(type==='greeting')sendGreeting(h.client);else sendUtterance(h.client,'cosyvoice-session');
      await waitForWire(h.messages,m=>m.type==='response_end'||m.type==='error');
      expect(h.messages.filter(m=>m.type==='error')).toEqual([]);
      expect(synthesizeCosyVoiceSpeechStream).toHaveBeenCalledWith(expect.objectContaining({apiKey:'cosyvoice-test',voice:'longfeifei_v3',model:'cosyvoice-v3-flash'}));
      expect(synthesizeBreezeSpeechStream).not.toHaveBeenCalled();expect(synthesizeSpeechStream).not.toHaveBeenCalled();
      if(type==='utterance')expect(transcribePcm).toHaveBeenCalledWith(expect.objectContaining({apiKey:'speech-key'}));
      expect(h.messages.some(m=>m.type==='audio')).toBe(true);
    }finally{await h.close()}
  });

  it.each(['utterance','greeting'])('routes %s synthesis through Breeze while retaining Doubao recognition',async(type)=>{
    vi.mocked(openChatStream).mockResolvedValue({provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){yield '你好，我们慢慢聊。';})()});vi.mocked(synthesizeBreezeSpeechStream).mockClear();vi.mocked(synthesizeSpeechStream).mockClear();
    const h=await startHarness(undefined,{SUMOER_TTS_PROVIDER:'breeze',BREEZE_API_KEY:'breeze-test',BREEZE_TTS_VOICE_ID:'synthetic-breeze-voice'});
    try{if(type==='greeting')sendGreeting(h.client);else sendUtterance(h.client,'breeze-session');await waitForWire(h.messages,m=>m.type==='response_end'||m.type==='error');expect(h.messages.filter(m=>m.type==='error')).toEqual([]);expect(synthesizeBreezeSpeechStream).toHaveBeenCalled();expect(synthesizeSpeechStream).not.toHaveBeenCalled();expect(h.messages.some(m=>m.type==='audio')).toBe(true)}finally{await h.close()}
  });
  it.each([false, true])("accepts fractional endedAt on the real single/fragmented protocol (fragmented=%s)", async (fragmented) => {
    vi.mocked(transcribePcm).mockClear();
    vi.mocked(openChatStream).mockResolvedValue({ provider: "mimo", metadata: { sources: [] }, deltas: (async function* () { yield "好的。"; })() });
    const h = await startHarness();
    try {
      const common = { sessionId: "fractional-session", utteranceId: "fractional-turn", provider: "mimo" };
      h.client.send(JSON.stringify({ type: "utterance", ...common, audio: "AQI=", endedAt: 1000.25, finalize: !fragmented }));
      if (fragmented) {
        h.client.send(JSON.stringify({ type: "utterance", ...common, audio: "AwQ=", append: true, endedAt: 1900.75 }));
        h.client.send(JSON.stringify({ type: "utterance_finalize", ...common, endedAt: 1900.75 }));
      }
      await waitForWire(h.messages, m => m.type === "response_end" || m.type === "error");
      expect(h.messages.filter(m => m.type === "error")).toEqual([]);
      expect(transcribePcm).toHaveBeenCalledOnce();
      expect(vi.mocked(transcribePcm).mock.calls[0][0].pcm).toEqual(Buffer.from(fragmented ? [1, 2, 3, 4] : [1, 2]));
    } finally { await h.close(); }
  });
  it.each(["utterance", "utterance_finalize"])("rejects invalid endedAt ranges/types for %s", async (type) => {
    const h = await startHarness();
    try {
      for (const endedAt of [0, -1, Number.MAX_SAFE_INTEGER + 1, "1000", null]) {
        const previous = h.messages.filter(m => m.type === "error").length;
        h.client.send(JSON.stringify({ type, audio: "AQI=", sessionId: "invalid", utteranceId: "invalid", endedAt }));
        await vi.waitFor(() => expect(h.messages.filter(m => m.type === "error")).toHaveLength(previous + 1));
      }
      // JSON cannot represent NaN/Infinity; invalid numeric tokens must also fail.
      for (const token of ["NaN", "Infinity", "1e400"]) {
        const previous = h.messages.filter(m => m.type === "error").length;
        h.client.send(`{"type":"${type}","audio":"AQI=","sessionId":"invalid","utteranceId":"invalid","endedAt":${token}}`);
        await vi.waitFor(() => expect(h.messages.filter(m => m.type === "error")).toHaveLength(previous + 1));
      }
    } finally { await h.close(); }
  });
  it("keeps the old response while candidate ASR is pending and resumes on empty speech", async () => {
    vi.mocked(openChatStream).mockResolvedValue({provider:"deepseek",metadata:{sources:[]},deltas:(async function*(){yield "原回答继续保留。";})()});
    vi.mocked(transcribePcm).mockResolvedValueOnce("原问题");
    const harness=await startHarness();
    try {
      sendUtterance(harness.client);
      const old=await waitForWire(harness.messages,m=>m.type==="response_end");
      let finish!:(value:string)=>void;
      vi.mocked(transcribePcm).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
      harness.client.send(JSON.stringify({type:"utterance",audio:"AQI=",sessionId:"session-1",utteranceId:"candidate-1",interruptionResponseId:old.responseId,finalize:true}));
      await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
      expect(harness.messages.some(m=>m.type==="interrupted"&&m.responseId===old.responseId)).toBe(false);
      finish("");
      await waitForWire(harness.messages,m=>m.type==="interruption_result"&&m.utteranceId==="candidate-1"&&m.confirmed===false&&m.reason==="no_speech");
      expect(harness.messages.some(m=>m.type==="interrupted"&&m.responseId===old.responseId)).toBe(false);
      expect(vi.mocked(openChatStream)).toHaveBeenCalledTimes(1);
    } finally {await harness.close();}
  });
  it("confirms recognized speech before interrupting and discards abandoned late recognition", async () => {
    vi.mocked(openChatStream).mockResolvedValue({provider:"deepseek",metadata:{sources:[]},deltas:(async function*(){yield "原回答。";})()});
    vi.mocked(transcribePcm).mockResolvedValueOnce("原问题");
    const harness=await startHarness();
    try {
      sendUtterance(harness.client);
      const old=await waitForWire(harness.messages,m=>m.type==="response_end");
      let finish!:(value:string)=>void;
      vi.mocked(transcribePcm).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
      harness.client.send(JSON.stringify({type:"utterance",audio:"AQI=",sessionId:"session-1",utteranceId:"candidate-late",interruptionResponseId:old.responseId,finalize:true}));
      await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
      harness.client.send(JSON.stringify({type:"interruption_abandon",responseId:old.responseId,utteranceId:"candidate-late"}));
      await new Promise(resolve=>setTimeout(resolve,20));finish("迟到的人声");
      await new Promise(resolve=>setTimeout(resolve,30));
      expect(harness.messages.some(m=>m.type==="interrupted"&&m.responseId===old.responseId)).toBe(false);
      vi.mocked(transcribePcm).mockResolvedValueOnce("现在停一下");
      harness.client.send(JSON.stringify({type:"utterance",audio:"AQI=",sessionId:"session-1",utteranceId:"candidate-confirmed",interruptionResponseId:old.responseId,finalize:true,endedAt:1700000000000.375}));
      const confirmed=await waitForWire(harness.messages,m=>m.type==="interruption_result"&&m.utteranceId==="candidate-confirmed");
      expect(confirmed).toMatchObject({responseId:old.responseId,confirmed:true,reason:"speech"});
      expect(harness.messages.some(m=>m.type==="interrupted"&&m.responseId===old.responseId)).toBe(false);
      harness.client.send(JSON.stringify({type:"interruption_commit",responseId:old.responseId,utteranceId:"candidate-confirmed"}));
      await waitForWire(harness.messages,m=>m.type==="interrupted"&&m.responseId===old.responseId);
      expect(harness.messages.indexOf(confirmed)).toBeLessThan(harness.messages.findIndex(m=>m.type==="interrupted"&&m.responseId===old.responseId));
    } finally {await harness.close();}
  });
  it.each(["completed", "unknown", "foreign_session"])("accepts completed playback speech once and rejects invalid old identities (%s)", async (identity) => {
    vi.mocked(transcribePcm).mockReset().mockResolvedValue("后续长句");
    vi.mocked(openChatStream).mockImplementation(async () => ({ provider: "mimo", metadata: { sources: [] }, deltas: (async function* () { yield "回答。"; })() }));
    const h = await startHarness();
    try {
      sendUtterance(h.client);
      const old = await waitForWire(h.messages, m => m.type === "response_end");
      h.client.send(JSON.stringify({ type: "playback_complete", responseId: old.responseId }));
      await waitForWire(h.messages, m => m.type === "transcript" && m.responseId === old.responseId && m.final);
      const turn = { type: "utterance", sessionId: identity === "foreign_session" ? "foreign" : "session-1", utteranceId: "late-turn", audio: "AQI=", finalize: true, interruptionResponseId: identity === "unknown" ? "unknown" : old.responseId };
      const before = h.turns.filter(t => t.role === "user").length;
      h.client.send(JSON.stringify(turn));
      await waitForWire(h.messages, m => m.type === "interruption_result" && m.utteranceId === "late-turn");
      if (identity === "completed") {
        await waitForWire(h.messages, m => m.type === "response_end" && m.responseId !== old.responseId);
        h.client.send(JSON.stringify(turn));
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(h.turns.filter(t => t.role === "user")).toHaveLength(before + 1);
      } else {
        expect(h.messages.find(m => m.type === "interruption_result" && m.utteranceId === "late-turn")).toMatchObject({ confirmed: false, reason: "recognition_failed" });
        expect(h.turns.filter(t => t.role === "user")).toHaveLength(before);
      }
    } finally { await h.close(); }
  });
  it.each(["before_submit", "during_asr", "after_confirm"])("preserves speech when provisional reply completes %s without cancelling a newer reply", async (completion) => {
    vi.mocked(transcribePcm).mockReset().mockResolvedValue("用户的新问题");
    vi.mocked(openChatStream).mockImplementation(async () => ({ provider: "mimo", metadata: { sources: [] }, deltas: (async function* () { yield "回答。"; })() }));
    vi.mocked(transcribePcm).mockResolvedValueOnce("原问题");
    const h = await startHarness();
    try {
      sendUtterance(h.client);
      const r1 = await waitForWire(h.messages, m => m.type === "response_end");
      let finish!: (text: string) => void;
      if (completion !== "before_submit") {
        vi.mocked(transcribePcm).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        h.client.send(JSON.stringify({ type: "utterance", sessionId: "session-1", utteranceId: "long-speech", audio: "AQI=", finalize: true, interruptionResponseId: r1.responseId }));
        await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
        if (completion === "after_confirm") {
          finish("长句没有丢失");
          await waitForWire(h.messages, m => m.type === "interruption_result" && m.confirmed === true);
        }
      }
      h.client.send(JSON.stringify({ type: "playback_complete", responseId: r1.responseId }));
      await waitForWire(h.messages, m => m.type === "transcript" && m.responseId === r1.responseId && m.final);
      if (completion === "after_confirm") {
        await waitForWire(h.messages, m => m.type === "transcript" && m.role === "user" && m.text === "长句没有丢失");
      } else {
        vi.mocked(transcribePcm).mockResolvedValueOnce("下一问题");
        sendUtterance(h.client);
        const r2 = await waitForWire(h.messages, m => m.type === "response_end" && m.responseId !== r1.responseId);
        if (completion === "before_submit") {
          vi.mocked(transcribePcm).mockResolvedValueOnce("长句没有丢失");
          h.client.send(JSON.stringify({ type: "utterance", sessionId: "session-1", utteranceId: "long-speech", audio: "AQI=", finalize: true, interruptionResponseId: r1.responseId }));
        } else finish("长句没有丢失");
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(h.messages.some(m => m.type === "interrupted" && m.responseId === r2.responseId)).toBe(false);
        h.client.send(JSON.stringify({ type: "playback_complete", responseId: r2.responseId }));
        await waitForWire(h.messages, m => m.type === "transcript" && m.role === "user" && m.text === "长句没有丢失");
        expect(h.messages.some(m => m.type === "interrupted" && m.responseId === r2.responseId)).toBe(false);
      }
      expect(h.turns.filter(t => t.role === "user" && t.content === "长句没有丢失")).toHaveLength(1);
    } finally { await h.close(); }
  });
  it("persists the Markdown source offset and retains unread links in the next model context", async () => {
    const source = "**第一句**。[车次](https://example.com)尾句。";
    vi.mocked(openChatStream).mockResolvedValue({
      provider: "mimo", metadata: { sources: [] },
      deltas: (async function* () { yield source; })(),
    });
    vi.mocked(synthesizeSpeechStream).mockImplementation(async function* () { yield Buffer.alloc(2); });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const ended = await waitForWire(harness.messages, m => m.type === "response_end");
      harness.client.send(JSON.stringify({ type: "playback_progress", responseId: ended.responseId, sequence: 0 }));
      harness.client.send(JSON.stringify({ type: "interrupt", responseId: ended.responseId }));
      await waitForWire(harness.messages, m => m.type === "interrupted");
      expect(harness.turns.at(-1)).toEqual({ role: "assistant", content: source,
        playback: { interrupted: true, incomplete: true, spokenPrefix: "第一句。", modelTextOffset: source.indexOf("[") } });
      vi.mocked(openChatStream).mockResolvedValue({ provider: "mimo", metadata: { sources: [] }, deltas: (async function* () { yield "继续。"; })() });
      sendUtterance(harness.client);
      await waitForWire(harness.messages, m => m.type === "response_end" && m.responseId !== ended.responseId);
      expect(vi.mocked(openChatStream).mock.calls.at(-1)![0].history).toContainEqual(expect.objectContaining({ role: "assistant",
        content: "**第一句**。\n[用户在此打断；以下为已生成但未播给用户的内容（播放位置为估计）]\n[车次](https://example.com)尾句。" }));
    } finally { await harness.close(); }
  });
  it("identifies the failed response when TTS stops after text was streamed", async () => {
    vi.mocked(openChatStream).mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [] },
      deltas: (async function* () { yield "第一句。第二句。"; })(),
    });
    vi.mocked(synthesizeSpeechStream)
      .mockImplementationOnce(async function* () { yield Buffer.from([0, 0]); })
      .mockImplementationOnce(async function* () { throw new Error("TTS second segment failed"); });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const partial = await waitForWire(harness.messages, (message) =>
        message.type === "transcript" && message.role === "assistant" && message.final === false);
      const failure = await waitForWire(harness.messages, (message) => message.type === "error");

      expect(failure).toMatchObject({
        code: "speech_error",
        responseId: partial.responseId,
      });
      expect(harness.messages.some((message) => message.type === "response_end")).toBe(false);
    } finally {
      await harness.close();
    }
  });
  it("queues an explicit spoken memory instruction without delaying the spoken reply", async () => {
    vi.mocked(transcribePcm).mockResolvedValueOnce("请记住，我以后更喜欢控制型卡组。 ");
    vi.mocked(openChatStream).mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [] },
      deltas: (async function* () { yield "记下了，用户。"; })(),
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const ended = await waitForWire(harness.messages, (message) => message.type === "response_end");
      expect(harness.enqueueExplicitMemory).toHaveBeenCalledWith(
        ended.responseId,
        "session-1",
        "请记住，我以后更喜欢控制型卡组。",
      );
      expect(vi.mocked(openChatStream).mock.calls[0][0].system).toMatch(
        /\[当前 Windows 本地时间\][\s\S]*Windows 本地时区，UTC[+-]\d{2}:\d{2}/,
      );
    } finally {
      await harness.close();
    }
  });
  it("answers a spoken clock question locally without opening a model stream", async () => {
    vi.mocked(transcribePcm).mockResolvedValueOnce("现在是几点？");
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      await waitForWire(harness.messages, (message) => message.type === "response_end");
      expect(vi.mocked(openChatStream)).not.toHaveBeenCalled();
      expect(harness.messages.some((message) =>
        message.type === "transcript"
        && message.role === "assistant"
        && String(message.text).includes("现在是"))).toBe(true);
      expect(vi.mocked(synthesizeSpeechStream)).toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });
  it("carries one stable operation id through voice search phases", async () => {
    vi.mocked(transcribePcm).mockResolvedValueOnce("搜索今天的新闻");
    vi.mocked(openChatStream).mockImplementation(async (chatInput: any) => {
      chatInput.onSearchPhase?.("search_plan", chatInput.searchOperationId);
      chatInput.onSearchPhase?.("search_quick", chatInput.searchOperationId);
      chatInput.onSearchPhase?.("search_complete", chatInput.searchOperationId);
      return {
        provider: "mimo",
        metadata: {
          sources: [{ title: "来源", url: "https://example.test/news" }],
          search: {
            requested: true,
            started: true,
            toolUsage: 1,
            pageUsage: 0,
            sources: [{ title: "来源", url: "https://example.test/news" }],
          },
        },
        deltas: (async function* () { yield "查到了。"; })(),
      };
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const ended = await waitForWire(harness.messages, (message) => message.type === "response_end");
      const phases = harness.messages.filter((message) => ["search_plan", "search_quick", "search_complete"].includes(message.stage));
      expect(phases).toHaveLength(3);
      expect(phases.every((message) => message.responseId === ended.responseId)).toBe(true);
      expect(new Set(phases.map((message) => message.searchOperationId)).size).toBe(1);
      expect(phases[0].searchOperationId).toEqual(expect.any(String));
      expect(harness.saveTurnLatency).toHaveBeenLastCalledWith(expect.objectContaining({
        channel: "voice",
        webSearchUsed: true,
        search: expect.objectContaining({ toolUsage: 1 }),
      }));
    } finally {
      await harness.close();
    }
  });
  it("keeps an active search when the user asks whether it is ready", async () => {
    vi.mocked(transcribePcm).mockClear()
      .mockResolvedValueOnce("搜索今天的新闻")
      .mockResolvedValueOnce("搜到了吗")
      .mockResolvedValueOnce("继续搜索");
    let finishSearch!: () => void;
    const searchGate = new Promise<void>((resolve) => { finishSearch = resolve; });
    let oldSignal: AbortSignal | undefined;
    vi.mocked(openChatStream).mockImplementation(async (input: any) => {
      if (!oldSignal) {
        oldSignal = input.signal;
        input.onSearchPhase?.("search_quick", input.searchOperationId);
        await searchGate;
      }
      return {
        provider: "mimo",
        metadata: { sources: [] },
        deltas: (async function* () { yield "查到了。"; })(),
      };
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const searching = await waitForWire(harness.messages, (message) => message.stage === "search_quick");
      sendUtterance(harness.client);
      await waitForWire(harness.messages, (message) =>
        message.type === "transcript" && message.role === "user" && message.text === "搜到了吗");

      expect(vi.mocked(openChatStream)).toHaveBeenCalledOnce();
      expect(oldSignal?.aborted).toBe(false);
      expect(harness.turns).toContainEqual({ role: "user", content: "搜到了吗" });
      expect(harness.messages).toContainEqual(expect.objectContaining({
        type: "status",
        state: "thinking",
        responseId: searching.responseId,
      }));
      finishSearch();
      const ended = await waitForWire(harness.messages, (message) =>
        message.type === "response_end" && message.responseId === searching.responseId);
      harness.client.send(JSON.stringify({ type: "playback_complete", responseId: ended.responseId }));
      await vi.waitFor(() => expect(harness.releases[0]).toHaveBeenCalledOnce());
      sendUtterance(harness.client);
      await waitForWire(harness.messages, (message) =>
        message.type === "response_end" && message.responseId !== searching.responseId);
      expect((vi.mocked(openChatStream).mock.calls[1][0] as any).searchHistory).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "user", content: "搜索今天的新闻" }),
      ]));
      expect((vi.mocked(openChatStream).mock.calls[1][0] as any).searchHistory)
        .not.toContainEqual(expect.objectContaining({ content: "搜到了吗" }));
    } finally {
      finishSearch();
      await harness.close();
    }
  });
  it("cancels an active search without starting another request when the user says stop", async () => {
    vi.mocked(transcribePcm).mockClear()
      .mockResolvedValueOnce("搜索今天的新闻")
      .mockResolvedValueOnce("停止搜索");
    let finishSearch!: () => void;
    const searchGate = new Promise<void>((resolve) => { finishSearch = resolve; });
    let oldSignal: AbortSignal | undefined;
    vi.mocked(openChatStream).mockImplementation(async (input: any) => {
      oldSignal = input.signal;
      input.onSearchPhase?.("search_quick", input.searchOperationId);
      await searchGate;
      return {
        provider: "mimo", metadata: { sources: [] },
        deltas: (async function* () { yield "不应继续。"; })(),
      };
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const searching = await waitForWire(harness.messages, (message) => message.stage === "search_quick");
      sendUtterance(harness.client);
      await waitForWire(harness.messages, (message) =>
        message.type === "interrupted" && message.responseId === searching.responseId);

      expect(oldSignal?.aborted).toBe(true);
      expect(vi.mocked(openChatStream)).toHaveBeenCalledOnce();
      expect(harness.turns).toContainEqual({ role: "user", content: "停止搜索" });
    } finally {
      finishSearch();
      await harness.close();
    }
  });
  it("cancels the old search and handles a new topic", async () => {
    vi.mocked(transcribePcm).mockClear()
      .mockResolvedValueOnce("搜索今天的新闻")
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return "搜索明天的天气";
      });
    let finishSearch!: () => void;
    const searchGate = new Promise<void>((resolve) => { finishSearch = resolve; });
    let oldSignal: AbortSignal | undefined;
    vi.mocked(openChatStream).mockImplementation(async (input: any) => {
      if (vi.mocked(openChatStream).mock.calls.length === 1) {
        oldSignal = input.signal;
        input.onSearchPhase?.("search_quick", input.searchOperationId);
        await searchGate;
      }
      return {
        provider: "mimo", metadata: { sources: [] },
        deltas: (async function* () { yield "新的回答。"; })(),
      };
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const searching = await waitForWire(harness.messages, (message) => message.stage === "search_quick");
      sendUtterance(harness.client);
      const interrupted = await waitForWire(harness.messages, (message) =>
        message.type === "interrupted" && message.responseId === searching.responseId);
      finishSearch();
      const ended = await waitForWire(harness.messages, (message) =>
        message.type === "response_end" && message.responseId !== interrupted.responseId);

      expect(oldSignal?.aborted).toBe(true);
      expect(vi.mocked(openChatStream)).toHaveBeenCalledTimes(2);
      expect((vi.mocked(openChatStream).mock.calls[1][0] as any).user).toBe("搜索明天的天气");
      const finalMetrics = harness.saveTurnLatency.mock.calls
        .map(([metrics]) => metrics)
        .find((metrics) => metrics.responseId === ended.responseId && metrics.totalMs !== undefined);
      expect(finalMetrics).toEqual(expect.objectContaining({ asrMs: expect.any(Number), totalMs: expect.any(Number) }));
      expect(finalMetrics.asrMs).toBeGreaterThanOrEqual(20);
      expect(finalMetrics.totalMs).toBeGreaterThanOrEqual(finalMetrics.asrMs);
    } finally {
      finishSearch();
      await harness.close();
    }
  });
  it("does not revive search state when the old search finishes during follow-up ASR", async () => {
    let finishAsr!: (text: string) => void;
    vi.mocked(transcribePcm).mockClear()
      .mockResolvedValueOnce("搜索今天的新闻")
      .mockImplementationOnce(async () => new Promise<string>((resolve) => { finishAsr = resolve; }));
    let finishSearch!: () => void;
    const searchGate = new Promise<void>((resolve) => { finishSearch = resolve; });
    let oldSignal: AbortSignal | undefined;
    vi.mocked(openChatStream).mockImplementation(async (input: any) => {
      oldSignal = input.signal;
      input.onSearchPhase?.("search_quick", input.searchOperationId);
      await searchGate;
      input.onSearchPhase?.("search_complete", input.searchOperationId);
      return {
        provider: "mimo", metadata: { sources: [] },
        deltas: (async function* () { yield "查到了。"; })(),
      };
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const searching = await waitForWire(harness.messages, (message) => message.stage === "search_quick");
      sendUtterance(harness.client);
      await vi.waitFor(() => expect(vi.mocked(transcribePcm)).toHaveBeenCalledTimes(2));
      finishSearch();
      await waitForWire(harness.messages, (message) =>
        message.type === "response_end" && message.responseId === searching.responseId);
      const completedAt = harness.messages.length;
      finishAsr("搜到了吗");
      await waitForWire(harness.messages, (message) =>
        message.type === "transcript" && message.role === "user" && message.text === "搜到了吗");

      expect(oldSignal?.aborted).toBe(false);
      expect(vi.mocked(openChatStream)).toHaveBeenCalledOnce();
      expect(harness.messages.slice(completedAt).some((message) => message.type === "status")).toBe(false);
    } finally {
      finishSearch();
      finishAsr?.("搜到了吗");
      await harness.close();
    }
  });
  it("does not treat another session's utterance as a search follow-up", async () => {
    vi.mocked(transcribePcm).mockClear()
      .mockResolvedValueOnce("搜索今天的新闻")
      .mockResolvedValueOnce("搜到了吗");
    let finishSearch!: () => void;
    const searchGate = new Promise<void>((resolve) => { finishSearch = resolve; });
    let oldSignal: AbortSignal | undefined;
    vi.mocked(openChatStream).mockImplementation(async (input: any) => {
      if (vi.mocked(openChatStream).mock.calls.length === 1) {
        oldSignal = input.signal;
        input.onSearchPhase?.("search_quick", input.searchOperationId);
        await searchGate;
      }
      return {
        provider: "mimo", metadata: { sources: [] },
        deltas: (async function* () { yield "新会话回答。"; })(),
      };
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client, "session-1");
      const searching = await waitForWire(harness.messages, (message) => message.stage === "search_quick");
      sendUtterance(harness.client, "session-2");
      await waitForWire(harness.messages, (message) =>
        message.type === "response_end" && message.responseId !== searching.responseId);

      expect(oldSignal?.aborted).toBe(true);
      expect(vi.mocked(openChatStream)).toHaveBeenCalledTimes(2);
      expect((vi.mocked(openChatStream).mock.calls[1][0] as any).user).toBe("搜到了吗");
    } finally {
      finishSearch();
      await harness.close();
    }
  });
  it("cancels stale follow-up ASR when a newer utterance arrives", async () => {
    let staleSignal: AbortSignal | undefined;
    vi.mocked(transcribePcm).mockClear()
      .mockResolvedValueOnce("搜索今天的新闻")
      .mockImplementationOnce(async (input: any) => {
        staleSignal = input.signal;
        return new Promise<string>((_resolve, reject) => input.signal.addEventListener(
          "abort", () => reject(input.signal.reason), { once: true },
        ));
      })
      .mockResolvedValueOnce("怎么还没好");
    let finishSearch!: () => void;
    const searchGate = new Promise<void>((resolve) => { finishSearch = resolve; });
    let oldSignal: AbortSignal | undefined;
    vi.mocked(openChatStream).mockImplementation(async (input: any) => {
      oldSignal = input.signal;
      input.onSearchPhase?.("search_quick", input.searchOperationId);
      await searchGate;
      return {
        provider: "mimo", metadata: { sources: [] },
        deltas: (async function* () { yield "查到了。"; })(),
      };
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      await waitForWire(harness.messages, (message) => message.stage === "search_quick");
      sendUtterance(harness.client);
      await vi.waitFor(() => expect(vi.mocked(transcribePcm)).toHaveBeenCalledTimes(2));
      sendUtterance(harness.client);
      await waitForWire(harness.messages, (message) =>
        message.type === "transcript" && message.role === "user" && message.text === "怎么还没好");

      expect(staleSignal?.aborted).toBe(true);
      expect(oldSignal?.aborted).toBe(false);
      expect(vi.mocked(openChatStream)).toHaveBeenCalledOnce();
      finishSearch();
      await waitForWire(harness.messages, (message) => message.type === "response_end");
    } finally {
      finishSearch();
      await harness.close();
    }
  });
  it("aborts both the search and follow-up ASR when the socket closes", async () => {
    let followUpSignal: AbortSignal | undefined;
    vi.mocked(transcribePcm).mockClear()
      .mockResolvedValueOnce("搜索今天的新闻")
      .mockImplementationOnce(async (input: any) => {
        followUpSignal = input.signal;
        return new Promise<string>((_resolve, reject) => input.signal.addEventListener(
          "abort", () => reject(input.signal.reason), { once: true },
        ));
      });
    let finishSearch!: () => void;
    const searchGate = new Promise<void>((resolve) => { finishSearch = resolve; });
    let oldSignal: AbortSignal | undefined;
    vi.mocked(openChatStream).mockImplementation(async (input: any) => {
      oldSignal = input.signal;
      input.onSearchPhase?.("search_quick", input.searchOperationId);
      await searchGate;
      return {
        provider: "mimo", metadata: { sources: [] },
        deltas: (async function* () { yield "不应发送。"; })(),
      };
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      await waitForWire(harness.messages, (message) => message.stage === "search_quick");
      sendUtterance(harness.client);
      await vi.waitFor(() => expect(vi.mocked(transcribePcm)).toHaveBeenCalledTimes(2));
      harness.client.close();
      await once(harness.client, "close");

      await vi.waitFor(() => {
        expect(oldSignal?.aborted).toBe(true);
        expect(followUpSignal?.aborted).toBe(true);
      });
    } finally {
      finishSearch();
      await harness.close();
    }
  });
  it("keeps voice ask-to-search wording without search phases", async () => {
    vi.mocked(transcribePcm).mockResolvedValueOnce("最近变化挺大");
    vi.mocked(openChatStream).mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [] },
      deltas: (async function* () { yield "可以先聊聊。"; })(),
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      await waitForWire(harness.messages, (message) => message.type === "response_end");
      const input = vi.mocked(openChatStream).mock.calls[0][0] as any;
      expect(input.agent.queryMemory).toBeTypeOf("function");
      expect(input.searchHint).toBeUndefined();
      expect(harness.messages.some((message) => typeof message.stage === "string" && message.stage.startsWith("search_"))).toBe(false);
    } finally {
      await harness.close();
    }
  });
  it.each([0, 7_199_999, 7_200_000, -1_000])("skips greeting %i ms after the last call ended", async (elapsed) => {
    const now = Date.parse("2026-09-06T10:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const harness = await startHarness(new Date(now - elapsed).toISOString());
    try {
      sendGreeting(harness.client);
      await waitForWire(harness.messages, (message) => message.type === "status" && message.reason === "greeting_cooldown");
      expect(openChatStream).not.toHaveBeenCalled();
      expect(harness.releases).toHaveLength(0);
      expect(harness.messages.some((message) => message.type === "audio" || message.type === "transcript")).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it("requires real call-end and current time in a greeting just beyond two hours", async () => {
    const now = Date.parse("2026-09-06T10:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const endedAt = new Date(now - 7_200_001).toISOString();
    vi.mocked(openChatStream).mockResolvedValue({
      provider: "mimo", metadata: { sources: [] },
      deltas: (async function* () { yield "用户，晚上好。"; })(),
    });
    const harness = await startHarness(endedAt);
    try {
      sendGreeting(harness.client);
      await waitForWire(harness.messages, (message) => message.type === "response_end");
      const prompt = vi.mocked(openChatStream).mock.calls[0][0];
      expect(prompt.system).toContain("必须综合考虑");
      expect(prompt.system).toContain(new Date(now).toISOString());
      expect(prompt.system).toContain(endedAt);
      expect(prompt.system).toContain("7200001 毫秒");
      expect(prompt.user).not.toContain("上一次聊天记录的时间");
    } finally {
      await harness.close();
    }
  });

  it("generates and speaks a contextual greeting instead of using a fixed client sentence", async () => {
    vi.mocked(openChatStream).mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [] },
      deltas: (async function* () {
        yield "用户又拨来了，方才说到的事还要接着聊吗？";
      })(),
    });
    const harness = await startHarness();
    try {
      sendGreeting(harness.client);
      const ended = await waitForWire(harness.messages, (message) => message.type === "response_end");
      expect(vi.mocked(openChatStream).mock.calls[0][0]).toMatchObject({
        requested: "mimo",
        webSearch: false,
        responseId: ended.responseId,
        history: [],
      });
      expect(vi.mocked(openChatStream).mock.calls[0][0].system).toContain("[当前 Windows 本地时间]");
      expect(vi.mocked(openChatStream).mock.calls[0][0].system).toContain("UTC+09:00");
      expect(vi.mocked(openChatStream).mock.calls[0][0].user).not.toContain("2026-09-01T20:32:00+09:00");
      expect(vi.mocked(openChatStream).mock.calls[0][0].user).toContain("不得声称已经搜索、查好或正在搜索");
      expect(harness.messages.some((message) => message.type === "audio" && message.responseId === ended.responseId)).toBe(true);
      expect(harness.messages.some((message) => message.type === "transcript" && message.text.includes("方才说到的事"))).toBe(true);

      harness.client.send(JSON.stringify({ type: "playback_complete", responseId: ended.responseId }));
      await vi.waitFor(() => expect(harness.turns.at(-1)).toEqual({
        role: "assistant",
        content: "用户又拨来了，方才说到的事还要接着聊吗？",
      }));
    } finally {
      await harness.close();
    }
  });

  it("cancels the old stream and does not persist an interrupted assistant reply", async () => {
    vi.mocked(openChatStream).mockImplementation(async (input) => ({
      provider: "mimo",
      metadata: { sources: [] },
      deltas: (async function* () {
        yield "旧回答的第一句。";
        await new Promise<void>((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
        });
        yield "这句永远不应继续生成。";
      })(),
    }));
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const audio = await waitForWire(harness.messages, (message) => message.type === "audio");
      harness.client.send(JSON.stringify({
        type: "playback_progress",
        responseId: audio.responseId,
        sequence: audio.sequence,
      }));
      harness.client.send(JSON.stringify({ type: "interrupt", responseId: audio.responseId }));
      await waitForWire(
        harness.messages,
        (message) => message.type === "interrupted" && message.responseId === audio.responseId,
      );

      expect(harness.turns).toEqual([
        { role: "user", content: "用户的新问题" },
        {
          role: "assistant",
          content: "旧回答的第一句。",
          playback: { interrupted: true, incomplete: true, spokenPrefix: "旧回答的第一句。", modelTextOffset: 8 },
        },
      ]);
      expect(harness.releases[0]).toHaveBeenCalledOnce();
      expect(harness.messages.filter((message) => message.type === "audio")).toHaveLength(1);
      expect(harness.messages.some(
        (message) => message.type === "transcript" && message.role === "assistant" && message.final === false,
      )).toBe(true);
      expect(harness.messages.filter(
        (message) => message.type === "transcript" && message.role === "assistant" && message.final === true,
      )).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  it("coalesces appended utterance fragments before running ASR and search", async () => {
    vi.mocked(transcribePcm).mockClear();
    vi.mocked(transcribePcm).mockResolvedValueOnce("今天李飞飞团队有什么突破");
    vi.mocked(openChatStream).mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [] },
      deltas: (async function* () { yield "已查到。"; })(),
    });
    const harness = await startHarness();
    try {
      const common = {
        sessionId: "session-1",
        provider: "mimo",
        sleepMode: false,
        contextRounds: 50,
        utteranceId: "utterance-search-1",
      };
      harness.client.send(JSON.stringify({
        type: "utterance",
        ...common,
        audio: "AQI=",
        append: false,
        finalize: false,
        endedAt: 1_000,
      }));
      harness.client.send(JSON.stringify({
        type: "utterance",
        ...common,
        audio: "AwQ=",
        append: true,
        finalize: false,
        endedAt: 1_900,
      }));
      harness.client.send(JSON.stringify({
        type: "utterance_finalize",
        sessionId: common.sessionId,
        utteranceId: common.utteranceId,
        endedAt: 1_900,
      }));

      await waitForWire(harness.messages, (message) => message.type === "response_end");
      expect(vi.mocked(transcribePcm)).toHaveBeenCalledOnce();
      expect(vi.mocked(transcribePcm).mock.calls[0][0].pcm).toEqual(Buffer.from([1, 2, 3, 4]));
      expect(harness.messages.filter((message) => message.type === "interrupted")).toHaveLength(0);
      expect(harness.turns[0]).toEqual({ role: "user", content: "今天李飞飞团队有什么突破" });
    } finally {
      await harness.close();
    }
  });

  it("persists full text and marks the unplayed suffix for the next model context", async () => {
    vi.mocked(transcribePcm).mockClear();
    vi.mocked(transcribePcm).mockImplementationOnce(async () => "天气怎么样");
    vi.mocked(openChatStream).mockImplementation(async (input) => {
      if (vi.mocked(openChatStream).mock.calls.length === 1) {
        return {
          provider: "mimo",
          metadata: { sources: [] },
          deltas: (async function* () {
            yield "今天天气很好。";
            await new Promise<void>((_resolve, reject) => {
              input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
            });
          })(),
        };
      }
      return {
        provider: "mimo",
        metadata: { sources: [] },
        deltas: (async function* () { yield "知道了。"; })(),
      };
    });
    vi.mocked(synthesizeSpeechStream).mockImplementationOnce(async function* () {
      yield Buffer.alloc(4);
      yield Buffer.alloc(2);
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const audio = await waitForWire(harness.messages, (message) => message.type === "audio" && message.sequence === 0);
      await waitForWire(harness.messages, (message) => message.type === "audio" && message.sequence === 1);
      harness.client.send(JSON.stringify({
        type: "playback_progress",
        responseId: audio.responseId,
        sequence: 0,
      }));
      harness.client.send(JSON.stringify({ type: "interrupt", responseId: audio.responseId }));
      await waitForWire(harness.messages, (message) =>
        message.type === "interrupted" && message.responseId === audio.responseId);

      expect(harness.turns).toContainEqual({
        role: "assistant",
        content: "今天天气很好。",
        playback: { interrupted: true, incomplete: true, spokenPrefix: "今天天气", modelTextOffset: 4 },
      });
      expect(harness.messages).toContainEqual(expect.objectContaining({
        type: "transcript",
        role: "assistant",
        text: "今天天气很好。",
        final: true,
        responseId: audio.responseId,
      }));

      sendUtterance(harness.client);
      await waitForWire(harness.messages, (message) => message.type === "response_end" && message.responseId !== audio.responseId);
      const secondInput = vi.mocked(openChatStream).mock.calls[1][0] as any;
      expect(secondInput.history).toEqual(expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: expect.stringContaining("用户在此打断"),
        }),
      ]));
      expect(secondInput.history.find((turn: any) => turn.role === "assistant").content).toContain("今天天气");
      expect(secondInput.history.find((turn: any) => turn.role === "assistant").content).toBe(
        "今天天气\n[用户在此打断；以下为已生成但未播给用户的内容（播放位置为估计）]\n很好。",
      );
    } finally {
      await harness.close();
    }
  });

  it("keeps generated text even when interrupted before any audio was played", async () => {
    vi.mocked(openChatStream).mockImplementation(async () => ({
      provider: "mimo", metadata: { sources: [] },
      deltas: (async function* () { yield "今天天气很好。"; })(),
    }));
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const ended = await waitForWire(harness.messages, (message) => message.type === "response_end");
      harness.client.send(JSON.stringify({ type: "interrupt", responseId: ended.responseId }));
      await waitForWire(harness.messages, (message) => message.type === "interrupted");
      expect(harness.turns).toContainEqual({
        role: "assistant", content: "今天天气很好。",
        playback: { interrupted: true, incomplete: true, spokenPrefix: "" },
      });
      expect(harness.messages).toContainEqual(expect.objectContaining({
        type: "transcript", text: "今天天气很好。", final: true,
      }));
      harness.client.send(JSON.stringify({ type: "playback_complete", responseId: ended.responseId }));
      sendUtterance(harness.client);
      await waitForWire(harness.messages, (message) => message.type === "response_end" && message.responseId !== ended.responseId);
      expect(harness.turns.filter((turn) => turn.role === "assistant")).toHaveLength(1);
      expect(vi.mocked(openChatStream).mock.calls[1][0].history).toContainEqual(expect.objectContaining({
        role: "assistant",
        content: "\n[用户在此打断；以下为已生成但未播给用户的内容（播放位置为估计）]\n今天天气很好。",
      }));
    } finally { await harness.close(); }
  });

  it("binds playback progress to its TTS sentence instead of the latest full transcript", async () => {
    vi.mocked(transcribePcm).mockImplementationOnce(async () => "多句回答");
    vi.mocked(openChatStream).mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [] },
      deltas: (async function* () { yield "第一句已播放。第二句尚未播放。"; })(),
    });
    vi.mocked(synthesizeSpeechStream)
      .mockImplementationOnce(async function* () { yield Buffer.alloc(2); })
      .mockImplementationOnce(async function* () { yield Buffer.alloc(2); });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const firstAudio = await waitForWire(harness.messages, (message) => message.type === "audio" && message.sequence === 0);
      await waitForWire(harness.messages, (message) => message.type === "audio" && message.sequence === 1);
      harness.client.send(JSON.stringify({
        type: "playback_progress",
        responseId: firstAudio.responseId,
        sequence: 0,
      }));
      harness.client.send(JSON.stringify({ type: "interrupt", responseId: firstAudio.responseId }));
      await waitForWire(harness.messages, (message) =>
        message.type === "interrupted" && message.responseId === firstAudio.responseId);

      expect(harness.turns).toContainEqual(expect.objectContaining({
        role: "assistant",
        content: "第一句已播放。第二句尚未播放。",
        playback: { interrupted: true, incomplete: true, spokenPrefix: "第一句已播放。", modelTextOffset: 7 },
      }));
    } finally {
      await harness.close();
    }
  });

  it("persists the assistant reply only after the client confirms playback completion", async () => {
    vi.mocked(openChatStream).mockResolvedValue({
      provider: "mimo",
      metadata: { sources: [] },
      deltas: (async function* () {
        yield "完整回答。";
      })(),
    });
    const harness = await startHarness();
    try {
      sendUtterance(harness.client);
      const ended = await waitForWire(harness.messages, (message) => message.type === "response_end");
      expect(harness.turns).toEqual([{ role: "user", content: "用户的新问题" }]);
      expect(vi.mocked(openChatStream).mock.calls[0][0].history).toEqual([]);
      expect(harness.messages.some(
        (message) => message.type === "transcript" && message.role === "assistant" && message.final === false,
      )).toBe(true);
      expect(harness.messages.some(
        (message) => message.type === "transcript" && message.role === "assistant" && message.final === true,
      )).toBe(false);

      harness.client.send(JSON.stringify({
        type: "playback_complete",
        responseId: ended.responseId,
      }));
      await vi.waitFor(() => expect(harness.turns).toEqual([
        { role: "user", content: "用户的新问题" },
        { role: "assistant", content: "完整回答。" },
      ]));
      expect(harness.messages.some(
        (message) => message.type === "transcript" && message.role === "assistant" && message.final === true,
      )).toBe(true);
      expect(harness.releases[0]).toHaveBeenCalledOnce();
    } finally {
      await harness.close();
    }
  });
});


describe('playback receipt backpressure',()=>{
 it.each(['reply','greeting'])('keeps %s bounded across a simulated screen-off stall longer than five minutes',async(kind)=>{
  vi.mocked(synthesizeSpeechStream).mockImplementation(async function*(){yield Buffer.alloc(48000*600,2);});
  vi.mocked(openChatStream).mockImplementation(async()=>({provider:'mimo',metadata:{sources:[]},deltas:(async function*(){yield '长回答。';})()}));
  const h=await startHarness();
  try{
   if(kind==='greeting')sendGreeting(h.client);else sendUtterance(h.client);
   const first=await waitForWire(h.messages,m=>m.type==='audio');
   const audio=()=>h.messages.filter(m=>m.type==='audio');
   const sent=()=>audio().reduce((n,m)=>n+Buffer.from(m.audio,'base64').length,0);
   await vi.waitFor(()=>expect(sent()).toBeGreaterThanOrEqual(480000));
   // Advance only wall time. Real sockets/timers still run; a paused device has
   // reported no playback, so elapsed time must never grant more queue space.
   const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+6*60*1000);
   await new Promise(r=>setTimeout(r,100));
   expect(sent()).toBe(480000);
   expect(h.messages.some(m=>m.type==='response_end')).toBe(false);
   const receipt=(responseId:string,sequence:number,playedBytes:number)=>h.client.send(JSON.stringify({type:'playback_progress',responseId,sequence,playedBytes}));
   receipt(first.responseId,0,24000);
   await new Promise(r=>setTimeout(r,60));
   expect(sent()).toBe(480000); // half a second cannot admit a one-second packet
   receipt(first.responseId,0,48000);
   await vi.waitFor(()=>expect(sent()).toBe(528000));
   receipt(first.responseId,0,24000); // stale and foreign receipts cannot grant space
   receipt('obsolete-response',100,48000);
   await new Promise(r=>setTimeout(r,60));
   expect(sent()).toBe(528000);
   expect(sent()-48000).toBeLessThanOrEqual(480000);
   clock.mockRestore();
  }finally{await h.close();}
 });
 it('bounds a fast long TTS response and resumes delivery only as playback advances',async()=>{
  vi.mocked(synthesizeSpeechStream).mockImplementation(async function*(){yield Buffer.alloc(48000*100,2);});
  vi.mocked(openChatStream).mockImplementation(async()=>({provider:'mimo',metadata:{sources:[]},deltas:(async function*(){yield '长回答。';})()}));
  const h=await startHarness();
  try{
   h.client.send(JSON.stringify({type:'utterance',audio:'AQI=',sessionId:'bounded',provider:'mimo'}));
   await vi.waitFor(()=>expect(h.messages.some(m=>m.type==='audio')).toBe(true));
   await new Promise(r=>setTimeout(r,100));
   const audio=()=>h.messages.filter(m=>m.type==='audio');
   expect(audio().every(m=>Buffer.from(m.audio,'base64').length<=48000)).toBe(true);
   expect(audio().reduce((n,m)=>n+Buffer.from(m.audio,'base64').length,0)).toBeLessThanOrEqual(480000);
   expect(h.messages.some(m=>m.type==='response_end')).toBe(false);
   let ack=-1;
   for(let attempts=0;attempts<100&&!h.messages.some(m=>m.type==='response_end');attempts++){
    for(const m of audio().filter(m=>m.sequence>ack)){h.client.send(JSON.stringify({type:'playback_progress',responseId:m.responseId,sequence:m.sequence,playedBytes:Buffer.from(m.audio,'base64').length}));ack=m.sequence;}
    await new Promise(r=>setTimeout(r,30));
   }
   expect(h.messages.some(m=>m.type==='response_end')).toBe(true);
   expect(audio().reduce((n,m)=>n+Buffer.from(m.audio,'base64').length,0)).toBe(48000*100);
  }finally{await h.close();}
 });
 it('cancels a reply waiting for playback capacity without sending its remaining audio',async()=>{
  vi.mocked(synthesizeSpeechStream).mockImplementation(async function*(){yield Buffer.alloc(48000*100,2);});
  vi.mocked(openChatStream).mockImplementation(async()=>({provider:'mimo',metadata:{sources:[]},deltas:(async function*(){yield '长回答。';})()}));
  const h=await startHarness();
  try{
   h.client.send(JSON.stringify({type:'utterance',audio:'AQI=',sessionId:'bounded',provider:'mimo'}));
   await vi.waitFor(()=>expect(h.messages.some(m=>m.type==='audio')).toBe(true));
   await new Promise(r=>setTimeout(r,100));
   const id=h.messages.find(m=>m.type==='audio')!.responseId;
   h.client.send(JSON.stringify({type:'interrupt',responseId:id}));
   await vi.waitFor(()=>expect(h.messages.some(m=>m.type==='interrupted')).toBe(true));
   const count=h.messages.filter(m=>m.type==='audio').length;
   await new Promise(r=>setTimeout(r,100));
   expect(h.messages.filter(m=>m.type==='audio')).toHaveLength(count);
   expect(h.messages.some(m=>m.type==='response_end'&&m.responseId===id)).toBe(false);
  }finally{await h.close();}
 });
});

describe('playback receipt validation',()=>{
 it('does not grant playback capacity for receipts naming unsent packets',async()=>{
  vi.mocked(synthesizeSpeechStream).mockImplementation(async function*(){yield Buffer.alloc(48000*100,2);});
  vi.mocked(openChatStream).mockImplementation(async()=>({provider:'mimo',metadata:{sources:[]},deltas:(async function*(){yield '长回答。';})()}));
  const h=await startHarness();
  try{
   sendUtterance(h.client);
   const audio=()=>h.messages.filter(m=>m.type==='audio');
   await vi.waitFor(()=>expect(audio()).toHaveLength(10));
   const id=audio()[0].responseId;
   for(let n=0;n<10;n++){
    h.client.send(JSON.stringify({type:'playback_progress',responseId:id,sequence:999999,playedBytes:48000}));
    await new Promise(r=>setTimeout(r,45));
   }
   const bytes=audio().reduce((n,m)=>n+Buffer.from(m.audio,'base64').length,0);
   expect(bytes).toBeLessThanOrEqual(480000);
  }finally{await h.close();}
 });
});

it('distinguishes a stalled hardware playback window from recovery without ending the call',async()=>{
 vi.mocked(synthesizeSpeechStream).mockImplementation(async function*(){yield Buffer.alloc(48000*20,2);});
 vi.mocked(openChatStream).mockImplementation(async()=>({provider:'mimo',metadata:{sources:[]},deltas:(async function*(){yield '长回答。';})()}));
 const h=await startHarness();
 try{
  sendUtterance(h.client,'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  const audio=()=>h.messages.filter(m=>m.type==='audio');
  await vi.waitFor(()=>expect(audio()).toHaveLength(10));
  const now=performance.now();const clock=vi.spyOn(performance,'now').mockReturnValue(now+4000);
  await vi.waitFor(()=>expect(h.diagnostics().filter(e=>e.event==='playback_stalled')).toHaveLength(1));
  h.client.send(JSON.stringify({type:'playback_progress',responseId:audio()[0].responseId,sequence:0,playedBytes:48000}));
  await vi.waitFor(()=>expect(audio()).toHaveLength(11));
  expect(h.diagnostics().filter(e=>e.event==='playback_resumed')).toHaveLength(1);
  expect(h.client.readyState).toBe(WebSocket.OPEN);clock.mockRestore();
 }finally{await h.close();}
});

import { setPromptOverrideReader } from '../shared/prompt-runtime.js';
it('uses current prompt overrides in the real voice greeting model request', async () => {
  vi.mocked(synthesizeSpeechStream).mockImplementation(async function* () { yield Buffer.from([0, 0, 1, 0]); });
  const restore = setPromptOverrideReader(id => id === 'greeting.voice.09' ? '问候用户模板覆盖' : id === 'greeting.voice.05' ? '问候系统模板覆盖' : undefined);
  vi.mocked(openChatStream).mockResolvedValue({provider:'deepseek',metadata:{sources:[]},deltas:(async function*(){yield '用户，你好。';})()});
  const h = await startHarness();
  try {
    sendGreeting(h.client);
    await waitForWire(h.messages, message => message.type === 'response_end' || message.type === 'error');
    expect(h.messages.filter(message => message.type === 'error')).toEqual([]);
    const input = vi.mocked(openChatStream).mock.calls.at(-1)![0];
    expect(input.user).toContain('问候用户模板覆盖');
    expect(input.system).toContain('问候系统模板覆盖');
    expect(input.agent?.greeting).toBe(true);
    expect(input.webSearch).toBe(false);
  } finally { restore(); await h.close(); }
});
