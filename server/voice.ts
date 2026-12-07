import { assessOptionalQuestion } from "./chat.js";
import { GrowthResponseScope } from "./growth/response-scope.js";
import { prepareMemoryForConversation, memoryReceiptOnly, resolveMemoryFeedback } from './memory-foreground.js';
import { promptText } from "../shared/prompt-runtime.js";
import {withUsageContext} from './usage.js';
import { setTimeout as waitForAudioDrain } from 'node:timers/promises';
import { prepareVoiceEngine, resolveVoiceEngine, voiceReplyRenderer } from "./voice/engine.js";
import { startStreamingRecognition, type StreamingRecognition } from "./voice/streaming-asr.js";
import {assessMemoryAcknowledgement} from "./memory-ack-policy.js";
import {recordCallDiagnostics} from './call-diagnostics.js';
import type { IncomingMessage, Server } from "node:http";
import { randomUUID } from "node:crypto";
import {gunzipSync} from 'node:zlib';
import {installVoiceRecovery,RecoverableVoiceSocket,voiceResponseId,recoverySourcesValid,type VoiceRecoveryJob} from './voice-recovery.js';
import {conversationRecoveryLimits} from './conversation-recovery.js';
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { buildSystemContext } from "../shared/persona.js";
import { resolveSpeechRuntimeConfig } from "../shared/config.js";
import { resolveLocalClockAnswer } from "../shared/local-clock.js";
import { conversationHistory, prepareConversationContext } from "./conversation-context.js";
import { filterRiskyTail } from "../shared/risk-output-filter.js";
import {
  AssistantContentStream,
  assistantSegmentsToDisplayText,
  assistantTurnToModelText,
  coalesceAssistantSegments,
  type AssistantSegment,
} from "../shared/assistant-content.js";
import { openChatStream, type ChatStream, type PreflightPlannerFactory } from "./chat.js";
import { describeSpeechError, transcribePcm } from "./ark-speech.js";
import { buildSessionAsrHints } from './asr-context.js';
import {captureVoiceRecognition, type VoiceRecognitionReview} from './asr-evidence.js';
import {synthesizeConfiguredSpeech} from './speech-synthesis.js';
import type { SumoerMemory } from "./memory.js";
import type { ConversationStore } from "./store.js";
import type { DreamCoordinator } from "./dream.js";
import type { ExplicitMemoryCoordinator } from "./explicit-memory.js";

function isExplicitSearchStop(text: string): boolean {
  return /^(?:先)?(?:别|不要|不用|停止|取消|结束)(?:再)?(?:搜|搜索|查|查询|检索)(?:了|吧|啦)?[。！!？?]*$/u.test(text.trim());
}

function searchTopic(text: string): string {
  return text
    .replace(/(?:我不是|不是说|不是|我说了|我|你|让你|叫你|麻烦|请|给我|继续|还在|到底|已经|怎么|为什么|搜索|搜一下|搜|查一下|查|查询|检索|了吗|了没|没有|还没|吗|呢|啊|呀|吧|的|一下)/gu, "")
    .replace(/[\s，,；;。！!？?]/gu, "");
}

function isSearchProgressUtterance(text: string): boolean {
  const normalized = text.trim().replace(/[。！!？?]+$/u, "");
  return /^(?:(?:你)?(?:还在)?(?:搜|搜索|查|查询)?(?:到|好|完|出来|有结果)(?:了)?(?:吗|没|没有|呢)?|怎么还没好|还要多久|怎么这么慢)$/u.test(normalized)
    || /^(?:请|麻烦你)?继续(?:搜|搜索|查|查询|检索)(?:吧|一下)?$/u.test(normalized)
    || /(?:不是|说了|让你|叫你).*(?:搜|查|查询|检索)/u.test(normalized);
}

function isSearchWaitFollowUp(text: string, original: string): boolean {
  const normalized = text.trim().replace(/[。！!？?]+$/u, "");
  if (isSearchProgressUtterance(normalized) && !/(?:不是|说了|让你|叫你)/u.test(normalized)) return true;
  if (!/(?:不是|说了|让你|叫你).*(?:搜|查|查询|检索)/u.test(normalized)) return false;
  const originalTopic = searchTopic(original);
  const nextTopic = searchTopic(normalized);
  if (!originalTopic || !nextTopic) return false;
  if (originalTopic.includes(nextTopic) || nextTopic.includes(originalTopic)) return true;
  const originalPairs = new Set([...originalTopic].slice(0, -1).map((char, index) => char + [...originalTopic][index + 1]));
  const nextPairs = [...nextTopic].slice(0, -1).map((char, index) => char + [...nextTopic][index + 1]);
  return nextPairs.filter((pair) => originalPairs.has(pair)).length >= Math.min(2, originalPairs.size);
}

// Older cached clients send fractional sample-clock milliseconds. Validate the
// original numeric range before rounding so invalid values are never coerced.
const EndedAt = z.number().positive().max(Number.MAX_SAFE_INTEGER)
  .transform(value => Math.max(1, Math.round(value)));

const Utterance = z.object({
  type: z.literal("utterance"),
  audio: z.string().min(1),
  sessionId: z.string().min(1),
  provider: z.enum(["auto", "mimo", "doubao", "deepseek"]).default("auto"),
  sleepMode: z.boolean().default(false),
  contextRounds: z.number().int().min(1).max(500).default(50),
  utteranceId: z.string().min(1).max(200).optional(),
  interruptionResponseId: z.string().min(1).max(200).optional(),
  append: z.boolean().default(false),
  finalize: z.boolean().default(false),
  endedAt: EndedAt.optional(),
});

const UtteranceFinalize = z.object({
  type: z.literal("utterance_finalize"),
  sessionId: z.string().min(1),
  utteranceId: z.string().min(1).max(200),
  interruptionResponseId: z.string().min(1).max(200).optional(),
  endedAt: EndedAt.optional(),
});

const Greeting = z.object({
  type: z.literal("greeting"),
  deliveryId:z.string().min(1).max(200).optional(),
  sessionId: z.string().min(1),
  provider: z.enum(["auto", "mimo", "doubao", "deepseek"]).default("auto"),
  sleepMode: z.boolean().default(false),
  contextRounds: z.number().int().min(1).max(500).default(50),
});

const SessionAttach = z.object({
  type: z.literal('session_attach'),
  sessionId: z.string().trim().min(1).max(160),
  diagnostics: z.unknown().optional(),
});

const Interrupt = z.object({
  type: z.literal("interrupt"),
  responseId: z.string().min(1),
});

const InterruptionDecision = z.object({
  type: z.enum(["interruption_abandon", "interruption_commit"]),
  responseId: z.string().min(1).max(200),
  utteranceId: z.string().min(1).max(200),
});

const PlaybackComplete = z.object({
  type: z.literal("playback_complete"),
  responseId: z.string().min(1),
});

const PlaybackStarted = z.object({
  type: z.literal("playback_started"),
  responseId: z.string().min(1),
  clientSpeechEndToPlaybackMs: z.number().finite().nonnegative().optional(),
  clientPlaybackEvidence: z.literal('device-playback-head').optional(),
}).refine(message => (message.clientSpeechEndToPlaybackMs === undefined) === (message.clientPlaybackEvidence === undefined), 'client playback evidence and timing must be paired');

const PlaybackProgress = z.object({
  type: z.literal("playback_progress"),
  responseId: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  playedBytes: z.number().int().nonnegative().optional(),
});

function send(socket: WebSocket, payload: Record<string, unknown>): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
}

async function* singleVoiceDelta(text: string): AsyncGenerator<string> {
  yield text;
}

export { streamVoiceReply, takeNaturalSentences } from "./voice/reply-stream.js";

export function attachVoiceServer(input: {
  server: Server;
  env: NodeJS.ProcessEnv;
  getPersona: () => string;
  /** Server-only experiment dependency; never accepted from websocket messages. */
  preflightPlanner?: PreflightPlannerFactory;
  onGrowthTurn?: () => void;
  getOwnerPrompt?: () => string;
  memory: SumoerMemory;
  store: ConversationStore;
  dreams: DreamCoordinator;
  explicitMemories: ExplicitMemoryCoordinator;
  authorize?: (request: IncomingMessage) => boolean;
  onSession?: (sessionId: string, socket: WebSocket) => void;
}): WebSocketServer {
  const voiceEngine = resolveVoiceEngine(input.env);
  const renderVoiceReply = voiceReplyRenderer(voiceEngine);
  const contextDependencies = {
    recall: (query: string) => input.memory.recall(query),
    buildSystem: (recall: Awaited<ReturnType<SumoerMemory["recall"]>>, sleepMode: boolean) => buildSystemContext({
      persona: input.getPersona(),ownerPrompt:input.getOwnerPrompt?.(), standing: input.memory.getStandingContext?.(), ...recall, sleepMode, memoryQueryMode: "on-demand",
    }),
  };
  const maxAudioBytes = 16 * 1024 * 1024;
  let closed = false;
  const wss = new WebSocketServer({ server: input.server, path: "/api/voice",
    maxPayload: Math.ceil(maxAudioBytes * 4 / 3) + 8192,
    verifyClient: ({ req }: { req: IncomingMessage }, accept) => {
      try {
        if (input.authorize && !input.authorize(req)) { accept(false, 401); return; }
      } catch {
        accept(false, 503); return;
      }
      if (voiceEngine === 'legacy') { accept(true); return; }
      const finish = (allowed: boolean) => {
        if (req.socket.destroyed) return;
        try { accept(allowed, allowed ? undefined : 503); }
        catch { req.socket.destroy(); }
      };
      void prepareVoiceEngine(voiceEngine).then(() => {
        finish(!closed);
      }, () => {
        console.error('LiveKit 语音引擎准备失败，已拒绝语音连接');
        finish(false);
      });
    },
  });
  wss.once('close', () => { closed = true; });
  const startVoiceSession = (socket: WebSocket) => {
    const recovery=socket instanceof RecoverableVoiceSocket?socket:undefined;
    const durable=()=>Boolean(recovery?.durable);
    const saveJob=(id:string,patch:Partial<VoiceRecoveryJob>)=>{
      if(!durable())return;
      const previous=input.store.recoveryGet<VoiceRecoveryJob>('voice.job',id);
      if(previous)input.store.recoveryPut('voice.job',id,previous.message.sessionId,{...previous,...patch});
    };
    // verifyClient has accepted this connection; never delay listening/recording.
    type AudioChunk = {
      sequence: number;
      segmentSequence: number;
      chunkSequence: number;
      text: string;
      bytes: number;
      sourceOffsets: number[];
    };
    type ActiveResponse = {
      responseId: string;
      sessionId: string;
      growthScope?: GrowthResponseScope;
      userText?: string;
      controller: AbortController;
      phase: "processing" | "awaiting_playback";
      assistantText?: string;
      assistantSegments?: AssistantSegment[];
      audioChunks: Map<number, AudioChunk>;
      lastPlaybackSequence?: number;
      lastPlaybackBytes?: number;
      spokenPrefix: string;
      modelTextOffset?: number;
      assistantPersisted: boolean;
      finalTranscriptSent: boolean;
      startedAt: number;
      firstPlaybackMs?: number;
      clientSpeechEndToPlaybackMs?: number;
      clientPlaybackEvidence?: 'device-playback-head';
      releaseDreamHold: () => void;
      released: boolean;
      generationTimer?:ReturnType<typeof setTimeout>;
      searchPending: boolean;
      searchOperationId?: string;
      searchStage?: "search_plan" | "search_quick" | "search_read" | "search_deep" | "search_complete";
    };
    type PendingUtterance = {
      message: z.infer<typeof Utterance>;
      chunks: Buffer[];
      endedAt?: number;
    };
    const recognitionStreams = new Map<string, StreamingRecognition>();
    const streamKey = (message: z.infer<typeof Utterance>) => JSON.stringify([message.sessionId, message.utteranceId]);
    const discardRecognition = (message: z.infer<typeof Utterance>) => {
      const key = streamKey(message);
      recognitionStreams.get(key)?.cancel();
      recognitionStreams.delete(key);
    };
    const discardPendingUtterance = (id: string) => {
      const pending = pendingUtterances.get(id);
      if (pending) discardRecognition(pending.message);
      pendingUtterances.delete(id);
    };
    const clearPendingUtterances = () => {
      for (const stream of recognitionStreams.values()) stream.cancel();
      recognitionStreams.clear();
      pendingUtterances.clear();
    };
    const createRecognitionStream = (message: z.infer<typeof Utterance>) => {
      const speech = resolveSpeechRuntimeConfig(input.env);
      const apiKey = speech.keySource ? input.env[speech.keySource]?.trim() : undefined;
      if (!apiKey) throw new Error('尚未配置豆包语音 API Key');
      return withUsageContext({trigger:'voice',stage:'asr.primary',sessionId:message.sessionId,traceId:randomUUID()},
        () => startStreamingRecognition({apiKey,resourceId:speech.asrResourceId,url:input.env.DOUBAO_ASR_URL,
          hints:buildSessionAsrHints(input.store,message.sessionId)}));
    };
    let active: ActiveResponse | undefined;
    const retrying=new Set<string>(),retryTimers=new Set<ReturnType<typeof setTimeout>>();
    let closed = false;
    let attachedSession: string | undefined;
    let followUpSequence = 0;
    let followUpController: AbortController | undefined;
    const responses = new Map<string, ActiveResponse>();
    const observeResponseMemory=(response:ActiveResponse,assistantText:string)=>{
      if(!response.userText)return;
      input.onGrowthTurn?.();
      if(input.memory.ensureTurnMemory){void input.memory.ensureTurnMemory({sessionId:response.sessionId,responseId:response.responseId,userText:response.userText,assistantText,turns:input.store.listSessionTurns(response.sessionId)}).catch(()=>undefined);}
      else input.memory.observeTurn?.(response.userText,assistantText);
    };
    const pendingUtterances = new Map<string, PendingUtterance>();
    const sessionHasEnded = (sessionId: string): boolean => {
      if (!input.store.getSession?.(sessionId)?.endedAt) return false;
      for (const [key, pending] of interruptionCandidates) {
        if (pending.message.sessionId !== sessionId) continue;
        clearTimeout(pending.commitTimer); pending.controller.abort(); interruptionCandidates.delete(key);
        abandonedInterruptions.add(key);
      }
      for (let index = deferredUtterances.length - 1; index >= 0; index--) {
        if (deferredUtterances[index].message.sessionId === sessionId) deferredUtterances.splice(index, 1);
      }
      for (const [id, owner] of interruptedResponses) if (owner === sessionId) interruptedResponses.delete(id);
      for (const [id,pending] of pendingUtterances) if (pending.message.sessionId===sessionId) discardPendingUtterance(id);
      for (const [key, stream] of recognitionStreams) {
        if (JSON.parse(key)[0] === sessionId) { stream.cancel(); recognitionStreams.delete(key); }
      }
      send(socket,{type:'session_attached',sessionId,status:'ended'});
      return true;
    };
    const release = (response: ActiveResponse) => {
      if (response.released) return;
      response.released = true;
      clearTimeout(response.generationTimer);
      response.growthScope?.dispose();
      response.releaseDreamHold();
    };
    const deriveSpokenPrefix = (response: ActiveResponse): string => {
      const chunks = [...response.audioChunks.values()].sort((left, right) => left.sequence - right.sequence);
      const lastPlayed = response.lastPlaybackSequence;
      if (lastPlayed === undefined || !chunks.length) return "";
      const groups = new Map<number, { text: string; totalBytes: number; playedBytes: number; sourceOffsets: number[] }>();
      for (const chunk of chunks) {
        const group = groups.get(chunk.segmentSequence) || { text: chunk.text, totalBytes: 0, playedBytes: 0, sourceOffsets: chunk.sourceOffsets };
        group.totalBytes += chunk.bytes;
        if (chunk.sequence < lastPlayed) group.playedBytes += chunk.bytes;
        else if (chunk.sequence === lastPlayed) {
          group.playedBytes += Math.min(chunk.bytes, response.lastPlaybackBytes ?? chunk.bytes);
        }
        groups.set(chunk.segmentSequence, group);
      }
      let prefix = "";
      for (const group of [...groups.values()]) {
        if (group.playedBytes >= group.totalBytes) {
          prefix += group.text;
          response.modelTextOffset = group.sourceOffsets.at(-1);
          continue;
        }
        if (group.playedBytes > 0) {
          // Ark exposes no word timestamps. A partial TTS segment is therefore
          // only a byte-ratio estimate; a fully played segment is exact.
          const ratio = Math.min(1, group.playedBytes / Math.max(1, group.totalBytes));
          const codePoints = [...group.text];
          const playedText = codePoints.slice(0, Math.floor(codePoints.length * ratio)).join("");
          prefix += playedText;
          if (playedText) response.modelTextOffset = group.sourceOffsets[playedText.length - 1];
        }
        break;
      }
      return prefix.trim();
    };
    const updatePlaybackProgress = (response: ActiveResponse, sequence: number, playedBytes?: number): void => {
      // A receipt for an unsent packet must never acknowledge the latest one.
      const normalized = sequence;
      if (normalized < 0) return;
      const chunk = response.audioChunks.get(normalized);
      if (!chunk) return;
      const normalizedBytes = playedBytes === undefined
        ? undefined
        : Math.min(chunk.bytes, Math.max(0, playedBytes));
      if (response.lastPlaybackSequence !== undefined) {
        if (normalized < response.lastPlaybackSequence) return;
        if (normalized === response.lastPlaybackSequence) {
          const previousBytes = response.lastPlaybackBytes ?? chunk.bytes;
          const nextBytes = normalizedBytes ?? chunk.bytes;
          if (nextBytes <= previousBytes) return;
        }
      }
      response.lastPlaybackSequence = normalized;
      response.lastPlaybackBytes = normalizedBytes;
      response.spokenPrefix = deriveSpokenPrefix(response);
    };
    // PCM is 24kHz/16-bit mono. Bound unacknowledged output to 10 seconds,
    // well below the existing Android 90-second queue guard. Never infer that
    // audio played from elapsed time: recording/focus loss can pause playback.
    const waitForPlaybackCapacity = async (response: ActiveResponse, incoming: number) => {
      const signal = response.controller.signal;
      const started=performance.now();let reported=false;
      while (true) {
        response.growthScope?.check();
        signal.throwIfAborted();
        if (closed) throw new DOMException('Voice socket closed', 'AbortError');
        let pending = 0;
        for (const chunk of response.audioChunks.values()) {
          if (response.lastPlaybackSequence === undefined || chunk.sequence > response.lastPlaybackSequence) pending += chunk.bytes;
          else if (chunk.sequence === response.lastPlaybackSequence) pending += chunk.bytes - (response.lastPlaybackBytes ?? chunk.bytes);
        }
        if (pending + incoming <= 48000 * 10) {
          if(reported)recordCallDiagnostics(input.store,[{event:'playback_resumed',timestamp:Date.now(),call:response.sessionId,waitMs:Math.round(performance.now()-started),pendingBytes:pending}]);
          return;
        }
        if(!reported&&performance.now()-started>=3000){
          reported=true;
          recordCallDiagnostics(input.store,[{event:'playback_stalled',timestamp:Date.now(),call:response.sessionId,waitMs:Math.round(performance.now()-started),pendingBytes:pending}]);
        }
        await waitForAudioDrain(25, undefined, { signal });
      }
    };
    const persistInterruptedAssistant = (response: ActiveResponse): boolean => {
      const spokenPrefix = response.spokenPrefix.trim();
      const text = response.assistantText?.trim();
      if (response.assistantPersisted || !text) return false;
      const playback = { interrupted: true, incomplete: true, spokenPrefix,
        ...(response.modelTextOffset === undefined ? {} : { modelTextOffset: response.modelTextOffset }) };
      input.store.appendTurn(
        response.sessionId,
        "assistant",
        text,
        response.assistantSegments,
        playback,
        response.responseId,
        response.growthScope?.receipt(),
      );
      response.assistantPersisted = true;
      observeResponseMemory(response,
        assistantTurnToModelText(text, response.assistantSegments,
          playback));
      return true;
    };
    const sendInterruptedTranscript = (response: ActiveResponse): void => {
      const text = response.assistantText?.trim();
      if (response.finalTranscriptSent || !text) return;
      response.finalTranscriptSent = true;
      send(socket, {
        type: "transcript",
        role: "assistant",
        text,
        segments: response.assistantSegments,
        final: true,
        responseId: response.responseId,
      });
    };
    const interrupt = (response: ActiveResponse, notify = true, cancelJob = true) => {
      if(cancelJob)saveJob(response.responseId,{status:'cancelled'});
      response.controller.abort(new DOMException("用户已打断当前回答", "AbortError"));
      response.spokenPrefix ||= deriveSpokenPrefix(response);
      persistInterruptedAssistant(response);
      if(durable()&&response.assistantPersisted&&response.assistantText){
        const playback={interrupted:true,incomplete:true,spokenPrefix:response.spokenPrefix};
        input.store.updateVoicePlayback(response.sessionId,response.responseId,playback);
        observeResponseMemory(response,assistantTurnToModelText(response.assistantText,response.assistantSegments,playback));
      }
      if(durable()&&cancelJob)input.store.recoveryCompactVoiceOutput(response.sessionId,response.responseId);
      release(response);
      responses.delete(response.responseId);
      if (active === response) active = undefined;
      if (notify) {
        sendInterruptedTranscript(response);
        send(socket, {
          type: "interrupted",
          responseId: response.responseId,
          spokenPrefix: response.spokenPrefix.trim() || undefined,
        });
        send(socket, { type: "status", state: "listening" });
      }
    };
    const scheduleResponseRetry=(response:ActiveResponse,error:unknown,work:()=>void):boolean=>{
      if(!durable()||closed)return false;
      const job=input.store.recoveryGet<VoiceRecoveryJob>('voice.job',response.responseId);
      if(!job||job.status==='cancelled'||job.attempt>=3||!recoverySourcesValid(input.store,job.growthReceipt))return false;
      const message=error instanceof Error?error.message:String(error);
      if(/没有识别到清晰|no.speech|未配置|API.Key|鉴权|authentication|unauthorized|forbidden|余额|insufficient|无效|冲突|存储已满|disk|SQLITE|安全策略|policy|内容拒绝/iu.test(message))return false;
      saveJob(response.responseId,{status:'running'});retrying.add(response.responseId);
      response.controller.abort(new DOMException('上游暂时中断，自动接续','AbortError'));release(response);
      const timer=setTimeout(()=>{
        retryTimers.delete(timer);retrying.delete(response.responseId);
        if(closed||input.store.recoveryGet<VoiceRecoveryJob>('voice.job',response.responseId)?.status!=='running'||active!==response)return;
        active=undefined;responses.delete(response.responseId);work();
      },250*2**Math.min(job.attempt-1,2));timer.unref();retryTimers.add(timer);
      send(socket,{type:'status',state:'thinking',stage:'generate',responseId:response.responseId});return true;
    };
    send(socket, { type: "status", state: "listening" });

    const recognizeVoice = async (message:z.infer<typeof Utterance>,signal:AbortSignal,apiKey:string) => withUsageContext({trigger:'voice',sessionId:message.sessionId,traceId:randomUUID()},async()=>{
      const pcm=Buffer.from(message.audio,'base64');
      const speech=resolveSpeechRuntimeConfig(input.env);
      const hints=buildSessionAsrHints(input.store,message.sessionId);
      let primary: string;
      if (voiceEngine === 'livekit') {
        const key = streamKey(message);
        const prestarted = recognitionStreams.get(key);
        recognitionStreams.delete(key);
        const stream = prestarted || createRecognitionStream(message);
        const abort = () => stream.cancel();
        signal.addEventListener('abort', abort, {once:true});
        try {
          if (signal.aborted) abort();
          if (!prestarted) { stream.write(pcm); stream.end(); }
          primary = await stream.result;
        } finally { signal.removeEventListener('abort', abort); stream.cancel(); }
      } else primary = await withUsageContext({trigger:'voice',stage:'asr.primary',sessionId:message.sessionId},()=>transcribePcm({hints,signal,apiKey,pcm,resourceId:speech.asrResourceId,url:input.env.DOUBAO_ASR_URL}));
      const text = primary.trim();
      if(!text)return {text,review:undefined};
      const review=captureVoiceRecognition({rawText:text,pcm,sessionId:message.sessionId,signal});
      return {text,review};
    });
    const persistVoice = (sessionId:string,text:string,responseId:string,review:VoiceRecognitionReview|undefined) => {
      if(!review)throw new Error('语音原始证据尚未保存，已暂停记忆写入');
      input.store.appendVoiceTurn(sessionId,text,responseId,review);
      if(durable()){
        const job=input.store.recoveryGet<VoiceRecoveryJob>('voice.job',responseId);
        if(job?.message.utteranceId)input.store.recoveryCompactVoiceInput(sessionId,job.message.utteranceId,responseId);
      }
    };

    const processUtterance = async (message: z.infer<typeof Utterance>, recognized?: {
      text: string;
      review?: VoiceRecognitionReview;
      requestStartedAt: number;
      asrCompletedAt: number;
    }) => {
      if (sessionHasEnded(message.sessionId)) return;
      const stableId=durable()&&message.utteranceId?voiceResponseId(message.sessionId,message.utteranceId):undefined;
      const previous=stableId?input.store.recoveryGet<VoiceRecoveryJob>('voice.job',stableId):undefined;
      if(stableId&&input.store.recoveryGet('voice.cancel',`${message.sessionId}:${stableId}`))return;
      if(previous?.status==='cancelled'||previous&&!recoverySourcesValid(input.store,previous.growthReceipt))return;
      const preservedText=previous?.partialText??'';
      const preservedSegments=previous?.partialSegments??[];
      if (active) interrupt(active);
      const response: ActiveResponse = {
        responseId: stableId??randomUUID(),
        sessionId: message.sessionId,
        startedAt: message.endedAt || Date.now(),
        controller: new AbortController(),
        phase: "processing",
        audioChunks: new Map(),
        spokenPrefix: "",
        assistantPersisted: false,
        finalTranscriptSent: false,
        releaseDreamHold: input.dreams.holdSession(message.sessionId),
        released: false,
        searchPending: false,
      };
      active = response;
      if(durable()){
        const prior=input.store.recoveryGet<VoiceRecoveryJob>('voice.job',response.responseId);
        input.store.recoveryPut('voice.job',response.responseId,message.sessionId,{...prior,message:prior?.status==='done'?prior.message:message,responseId:response.responseId,status:prior?.status==='done'?'done':'running',attempt:(prior?.attempt??0)+(prior?.status==='done'?0:1),recognized:prior?.status==='done'?prior.recognized:recognized??prior?.recognized});
        if(prior?.status!=='done')input.store.recoveryPut('voice.attempt',`${response.responseId}:${(prior?.attempt??0)+1}`,message.sessionId,{responseId:response.responseId,attempt:(prior?.attempt??0)+1,continuationOf:prior?.attempt,preservedText:prior?.partialText??'',createdAt:Date.now()},true);
      }
      responses.set(response.responseId, response);
      response.growthScope = new GrowthResponseScope(() => interrupt(response));
      if(previous){
        response.userText=(previous.recognized as {text?:string}|undefined)?.text;
        response.assistantText=preservedText;response.assistantSegments=preservedSegments;
        for(const {value:chunk} of input.store.recoveryList<AudioChunk&{responseId:string}>('voice.chunk',message.sessionId))if(chunk.responseId===response.responseId)response.audioChunks.set(chunk.sequence,chunk);
        const playback=input.store.recoveryGet<{sequence:number;playedBytes?:number}>('voice.playback',response.responseId);
        if(playback)updatePlaybackProgress(response,playback.sequence,playback.playedBytes);
        const records=(previous.growthReceipt??[]).map(item=>input.store.growth.get(item.claimId)).filter(item=>item!==undefined);
        response.growthScope.consume(records,id=>input.store.growth.get(id));
        if(previous.status==='done'){
          response.phase='awaiting_playback';response.assistantPersisted=true;return;
        }
      }
      if(durable()){
        response.generationTimer=setTimeout(()=>{
          saveJob(response.responseId,{status:'failed'});
          interrupt(response,true,false);
          send(socket,{type:'error',code:'recovery_timeout',message:'本轮回答超过恢复时限，已保留原话和已生成内容',responseId:response.responseId});
        },conversationRecoveryLimits.maxTaskMs);response.generationTimer.unref();
      }
      try {
        input.store.saveTurnLatency({
          responseId: response.responseId,
          sessionId: message.sessionId,
          channel: "voice",
          webSearchUsed: false,
        });
        const speech = resolveSpeechRuntimeConfig(input.env);
        const apiKey = speech.keySource ? input.env[speech.keySource]?.trim() : undefined;
        if (!apiKey) throw new Error("尚未配置豆包语音 API Key");
        const requestStartedAt = recognized?.requestStartedAt ?? Date.now();
        send(socket, {
          type: "status",
          state: "thinking",
          responseId: response.responseId,
        });
        const recognition=recognized || await recognizeVoice(message,response.controller.signal,apiKey);
        saveJob(response.responseId,{recognized:{...recognition,requestStartedAt,asrCompletedAt:recognized?.asrCompletedAt??Date.now()}});
        const userText=recognition.text;
        response.controller.signal.throwIfAborted();
        if (sessionHasEnded(message.sessionId)) return;
        if (!userText) throw new Error("没有识别到清晰的人声，请再说一次");
        response.userText = userText;
        const asrCompletedAt = recognized?.asrCompletedAt ?? Date.now();
        const history = conversationHistory((input.store.listRollingContextTurns ?? input.store.listContextTurns).call(input.store, message.sessionId, message.contextRounds));
        const searchHistory = conversationHistory(input.store.listSessionTurns(message.sessionId).filter((turn) =>
          turn.role !== "user" || (!isSearchProgressUtterance(turn.content) && !isExplicitSearchStop(turn.content))));
        persistVoice(message.sessionId,userText,response.responseId,recognition.review);
        input.explicitMemories.enqueue(response.responseId, message.sessionId, userText.trim());
        send(socket, {
          type: "transcript",
          role: "user",
          text: userText,
          final: true,
          responseId: response.responseId,
          utteranceId: message.utteranceId,
        });

        const preparedMemory = await prepareMemoryForConversation(input.memory.prepareMemoryTurn ? () => input.memory.prepareMemoryTurn({ sessionId: message.sessionId, responseId: response.responseId, userText, turns: input.store.listSessionTurns(message.sessionId) }) : undefined, response.controller.signal, userText);
        response.controller.signal.throwIfAborted();
        if (sessionHasEnded(message.sessionId)) return;
        const localAnswer = resolveLocalClockAnswer(userText);
        const searched = false;
        const searchOperationId = randomUUID();
        response.searchPending = false;
        response.searchOperationId = searchOperationId;
        let memoryRecallMs: number | undefined;
        let modelOpenedAt: number | undefined;
        let chat: ChatStream;
        const receiptOnly=memoryReceiptOnly(userText,preparedMemory);
        if(receiptOnly){
          send(socket,{type:'status',state:'thinking',stage:'generate',responseId:response.responseId});
          chat={provider:'local-memory',deltas:singleVoiceDelta(''),metadata:{sources:[]}};
        } else if (localAnswer) {
          send(socket, { type: "status", state: "thinking", stage: "generate", responseId: response.responseId });
          chat = { provider: "demo", deltas: singleVoiceDelta(preservedText?(localAnswer.startsWith(preservedText)?localAnswer.slice(preservedText.length):''):localAnswer), metadata: { sources: [] } };
        } else {
          send(socket, { type: "status", state: "thinking", stage: "memory", responseId: response.responseId });
          const context = await response.growthScope!.run(() => prepareConversationContext({ text: userText, sleepMode: message.sleepMode, signal: response.controller.signal, recall: false }, contextDependencies));
          memoryRecallMs = context.memoryRecallMs;
          if (!searched) send(socket, { type: "status", state: "thinking", stage: "generate", responseId: response.responseId });
          modelOpenedAt = Date.now();
          chat = await withUsageContext({trigger:'conversation',sessionId:message.sessionId,traceId:response.responseId},()=>openChatStream({
            retrievalMode: voiceEngine === 'livekit' ? 'preflight' : undefined,
            groundedReply: voiceEngine === 'livekit',
            memoryFeedback: preparedMemory?.feedback,
            preflightPlanner: input.preflightPlanner,
            responseId: response.responseId,
            requested: message.provider,
            system: [context.system, promptText("greeting.voice.asr-ambiguity"), preparedMemory?.systemContext, preparedMemory?.feedback ? promptText("greeting.voice.01") : undefined,
              preservedText?`刚才回答因服务器重启暂停。此前已生成的原文作为不可修改的上一尝试保留：${JSON.stringify(preservedText)}。本次是接续尝试，只输出紧接其后的内容，不复述、不改写上述原文，不重新开头；原回答已经说完时只简短自然收尾。`:undefined].filter(Boolean).join('\n\n'),
            history,
            searchHistory,
            user: userText,
            currentUserSourceStatus: recognition.review?.status ?? 'pending',
            webSearch: true,
            agent: { queryMemory: (query, topK, signal) => response.growthScope!.run(() => input.memory.queryMemory(query, topK, signal, { sessionId: message.sessionId })) },
            env: input.env,
            signal: response.controller.signal,
            searchOperationId,
            onSearchResult: (search) => input.store.saveTurnLatency({ responseId: response.responseId, sessionId: message.sessionId, channel: "voice", search, webSearchUsed: Boolean(search.toolUsage || search.sources.length) }),
            onSearchPhase: (stage, currentSearchOperationId) => {
              response.searchPending = stage !== "search_complete";
              response.searchOperationId = currentSearchOperationId;
              if (stage.startsWith("search_")) response.searchStage = stage;
              send(socket, {
                type: "status", state: "thinking", stage, responseId: response.responseId,
                searchOperationId: currentSearchOperationId,
              });
            },
          }));
        }
        let speaking = false;
        let ttsAnnounced = false;
        let generationAnnounced = !searched;
        let audioSequence = Math.max(-1,...response.audioChunks.keys())+1;
        let modelFirstDeltaAt: number | undefined;
        let firstAudioAt: number | undefined;
        let synthesizedOffset=previous?.synthesizedOffset??0;
        const renderOptions:Parameters<typeof renderVoiceReply>[0] = {
          deltas: chat.deltas,
          currentUserText: userText,
          assessOptionalQuestion: question => withUsageContext({trigger:"conversation",sessionId:message.sessionId,traceId:response.responseId,responseId:response.responseId},()=>assessOptionalQuestion({question,user:userText,history,env:input.env,signal:response.controller.signal})),
          confirmMemoryAcknowledgement:()=>preparedMemory?.receipt ? Promise.resolve(preparedMemory.receipt) : input.memory.ensureTurnMemory?input.memory.ensureTurnMemory({sessionId:message.sessionId,responseId:response.responseId,userText,turns:input.store.listSessionTurns(message.sessionId)}):Promise.resolve({status:"failed",written:0,existing:0,rejected:0,failed:1,cardIds:[],reasons:["unavailable"]}),
          memoryFeedback: preservedText?undefined:preparedMemory?.feedback,
          memoryFeedbackOnly: receiptOnly&&!preservedText,
          resolveMemoryFeedback: receiptOnly ? ()=>resolveMemoryFeedback(preparedMemory,response.controller.signal) : undefined,
          assessMemoryAcknowledgement:reply=>assessMemoryAcknowledgement(reply,input.env),
          onFirstDelta: () => {
            modelFirstDeltaAt ||= Date.now();
          },
          onTextDelta: (_delta, text, segments) => {
            response.growthScope?.check();
            response.controller.signal.throwIfAborted();
            response.searchPending = false;
            // Keep the latest displayed text for normal completion and for the
            // played-prefix calculation if the user interrupts this response.
            response.assistantText = preservedText+text;
            response.assistantSegments = coalesceAssistantSegments([...preservedSegments,...segments]);
            saveJob(response.responseId,{partialText:response.assistantText,partialSegments:response.assistantSegments,growthReceipt:response.growthScope?.receipt()});
            if (!generationAnnounced) {
              generationAnnounced = true;
              send(socket, { type: "status", state: "thinking", stage: "generate", responseId: response.responseId });
            }
            send(socket, {
              type: "transcript",
              role: "assistant",
              text:response.assistantText,
              segments:response.assistantSegments,
              final: false,
              responseId: response.responseId,
            });
          },
          signal: response.controller.signal,
          synthesize: (text, signal, voiceContext) => {
            if (!ttsAnnounced) {
              ttsAnnounced = true;
              send(socket, { type: "status", state: "thinking", stage: "tts", responseId: response.responseId });
            }
            return usageVoiceSynthesis({env:input.env,text,voiceContext,signal},{trigger:'conversation',stage:'tts.reply',sessionId:message.sessionId,responseId:response.responseId,traceId:response.responseId});
          },
          onSegmentEvent: (event) => {
            input.store.appendTtsSegmentLog?.({ responseId: response.responseId, ...event });
            if(durable()&&event.event==='complete'&&event.text){
              const position=(response.assistantText??'').indexOf(event.text,synthesizedOffset);
              if(position>=0){synthesizedOffset=position+event.text.length;saveJob(response.responseId,{synthesizedOffset});}
            }
          },
          onAudio: async ({ audio, text, sequence: segmentSequence, chunkSequence, sourceOffsets, readyAtMs, synthesisWaitMs }) => {
            if (!firstAudioAt) {
              firstAudioAt = Date.now();
              send(socket, {
                type: "metrics",
                asrMs: asrCompletedAt - requestStartedAt,
                modelFirstTokenMs: modelFirstDeltaAt ? modelFirstDeltaAt - asrCompletedAt : undefined,
                firstAudioMs: firstAudioAt - asrCompletedAt,
                endToFirstAudioMs: message.endedAt ? Math.max(0, firstAudioAt - message.endedAt) : undefined,
              });
            }
            if (!speaking) {
              speaking = true;
              send(socket, {
                type: "status",
                state: "speaking",
                stage: "playback",
                responseId: response.responseId,
              });
            }
            if (audio.length % 2) throw new Error('TTS PCM is not sample aligned');
            // A provider may coalesce a very large chunk; split before applying
            // the same window used for normal small streaming packets.
            for (let offset = 0; offset < audio.length; offset += 48000) {
              const part = audio.subarray(offset, offset + 48000);
              await waitForPlaybackCapacity(response, part.length);
            response.audioChunks.set(audioSequence, {
              sequence: audioSequence,
              segmentSequence,
              chunkSequence,
              text,
              bytes: part.byteLength,
              sourceOffsets,
            });
            if(durable())input.store.recoveryPut('voice.chunk',`${response.responseId}:${String(audioSequence).padStart(12,'0')}`,response.sessionId,{...response.audioChunks.get(audioSequence),responseId:response.responseId},true);
            send(socket, {
              type: "audio",
              audio: part.toString("base64"),
              format: "pcm_s16le",
              sampleRate: 24_000,
              sequence: audioSequence,
              segmentSequence,
              chunkSequence,
              responseId: response.responseId,
              serverAudioReadyMs: readyAtMs,
              serverSynthesisWaitMs: offset === 0 ? synthesisWaitMs : 0,
            });
            audioSequence += 1;
            }
          },
          onTextComplete: (text) => {
            if (!text&&!preservedText) throw new Error("对话模型没有返回可用文本");
          },
        };
        const unvoiced=preservedText.slice(synthesizedOffset);
        if(unvoiced.trim())await renderVoiceReply({...renderOptions,deltas:singleVoiceDelta(unvoiced),onTextDelta:undefined,assessOptionalQuestion:undefined});
        const reply = await renderVoiceReply(renderOptions);
        if (!reply.segments&&!preservedText) throw new Error("语音回答没有可播放内容");
        response.controller.signal.throwIfAborted();
        response.assistantText = preservedText+reply.text;
        response.assistantSegments = coalesceAssistantSegments([...preservedSegments,...(reply.contentSegments??[])]);
        input.store.saveTurnLatency({
          responseId: response.responseId,
          sessionId: message.sessionId,
          channel: "voice",
          provider: localAnswer ? "local-clock" : chat.provider,
          asrMs: asrCompletedAt - requestStartedAt,
          memoryRecallMs,
          modelOpenMs: modelOpenedAt ? Math.max(0, (modelFirstDeltaAt || Date.now()) - modelOpenedAt) : undefined,
          modelFirstTokenMs: modelFirstDeltaAt ? modelFirstDeltaAt - asrCompletedAt : undefined,
          firstTextSentMs: modelFirstDeltaAt ? modelFirstDeltaAt - asrCompletedAt : undefined,
          ttsFirstAudioMs: firstAudioAt ? firstAudioAt - asrCompletedAt : undefined,
          firstPlaybackMs: response.firstPlaybackMs,
          clientSpeechEndToPlaybackMs: response.clientSpeechEndToPlaybackMs,
          clientPlaybackEvidence: response.clientPlaybackEvidence,
          totalMs: Date.now() - requestStartedAt,
          webSearchUsed: Boolean(chat.metadata.search?.toolUsage || chat.metadata.webSearchUsage?.toolUsage || chat.metadata.sources.length),
          search: chat.metadata.search,
        });
        response.phase = "awaiting_playback";
        clearTimeout(response.generationTimer);
        if(durable()){
          input.store.appendTurn(response.sessionId,'assistant',response.assistantText,response.assistantSegments,{interrupted:false,incomplete:true,spokenPrefix:response.spokenPrefix},response.responseId,response.growthScope?.receipt());
          response.assistantPersisted=true;
          saveJob(response.responseId,{status:'done',partialText:response.assistantText,partialSegments:response.assistantSegments,growthReceipt:response.growthScope?.receipt()});
        }
        send(socket, { type: "response_end", responseId: response.responseId });
      } catch (error) {
        if (isAbortError(error)) return;
        if(scheduleResponseRetry(response,error,()=>{
          const job=input.store.recoveryGet<VoiceRecoveryJob>('voice.job',response.responseId);
          const source=input.store.recoveryVoiceSource(message.sessionId,response.responseId);
          void processUtterance(message,(source?{...job?.recognized as object,...source}:job?.recognized) as Parameters<typeof processUtterance>[1]);
        }))return;
        saveJob(response.responseId,{status:'failed'});
        const noSpeech = error instanceof Error && error.message.includes("没有识别到清晰的人声");
        send(socket, {
          type: "error",
          code: noSpeech ? "no_speech" : "speech_error",
          message: describeSpeechError(error),
          responseId: response.responseId,
        });
        if (active === response) settleFailedResponse(response);
      } finally {
        if (!retrying.has(response.responseId)&&active === response && response.phase !== "awaiting_playback") {
          active = undefined;
          responses.delete(response.responseId);
          release(response);
          send(socket, { type: "status", state: "listening" });
          drainDeferredUtterances();
        }
      }
    };

    const cancelFollowUpRecognition = (): void => {
      followUpSequence += 1;
      followUpController?.abort(new DOMException("已收到更新的语音", "AbortError"));
      followUpController = undefined;
    };

    const handleSearchFollowUp = async (message: z.infer<typeof Utterance>, searchResponse: ActiveResponse) => {
      const sequence = ++followUpSequence;
      followUpController?.abort(new DOMException("已收到更新的语音", "AbortError"));
      const controller = new AbortController();
      followUpController = controller;
      try {
        const speech = resolveSpeechRuntimeConfig(input.env);
        const apiKey = speech.keySource ? input.env[speech.keySource]?.trim() : undefined;
        if (!apiKey) throw new Error("尚未配置豆包语音 API Key");
        const requestStartedAt = Date.now();
        const recognition=await recognizeVoice(message,controller.signal,apiKey);
        const userText=recognition.text;
        controller.signal.throwIfAborted();
        if (sessionHasEnded(message.sessionId)) return;
        if (closed || sequence !== followUpSequence || !userText) return;
        const asrCompletedAt = Date.now();

        const sameResponse = active === searchResponse;
        const persistFollowUp = () => {
          const responseId = randomUUID();
          persistVoice(message.sessionId,userText,responseId,recognition.review);
          send(socket, { type: "transcript", role: "user", text: userText, final: true, responseId });
        };
        if (isExplicitSearchStop(userText)) {
          persistFollowUp();
          if (sameResponse) interrupt(searchResponse);
          return;
        }
        if (isSearchWaitFollowUp(userText, searchResponse.userText || "")) {
          persistFollowUp();
          if (sameResponse && searchResponse.searchPending) {
            send(socket, {
              type: "status", state: "thinking", stage: searchResponse.searchStage || "search_quick",
              responseId: searchResponse.responseId, searchOperationId: searchResponse.searchOperationId,
            });
          }
          return;
        }
        if (!sameResponse && active) return;
        followUpController = undefined;
        followUpSequence += 1;
        await processUtterance(message, { text: userText, review:recognition.review, requestStartedAt, asrCompletedAt });
      } catch (error) {
        if (!isAbortError(error) && !closed && sequence === followUpSequence) {
          send(socket, { type: "error", code: "speech_error", message: describeSpeechError(error) });
        }
      } finally {
        if (followUpController === controller) followUpController = undefined;
      }
    };

    const interruptionCandidates = new Map<string, {
      responseId: string; controller: AbortController; message: z.infer<typeof Utterance>;
      disposition: "interruption" | "completed" | "retained";
      recognized?: { text: string; review?: VoiceRecognitionReview; requestStartedAt: number; asrCompletedAt: number };
      confirmed?: boolean;
      commitTimer?: ReturnType<typeof setTimeout>;
    }>();
    // A resumed provisional reply can finish before the user's sentence/ASR.
    // Remember only natural completion, scoped to the originating session.
    const completedResponses = new Map<string, string>();
    // Only already submitted speech may survive a committed interruption. This
    // is distinct from natural playback completion and never completes old audio.
    const interruptedResponses = new Map<string, string>();
    const submissionOrders = new Map<string, number>();
    let submissionSequence = 0;
    const orderOf = (message: z.infer<typeof Utterance>) => submissionOrders.get(candidateKey(message.interruptionResponseId!, message.utteranceId!)) ?? Number.MAX_SAFE_INTEGER;
    const deferredUtterances: Array<{ message: z.infer<typeof Utterance>; recognized?: { text: string; review?:VoiceRecognitionReview; requestStartedAt: number; asrCompletedAt: number } }> = [];
    const drainDeferredUtterances = () => {
      if (closed || active) return;
      deferredUtterances.sort((a, b) => orderOf(a.message) - orderOf(b.message));
      while (deferredUtterances.length && sessionHasEnded(deferredUtterances[0].message.sessionId)) { /* purge ended session */ }
      const next = deferredUtterances[0];
      if (!next) return;
      // A later ASR result must not overtake an earlier sentence, including one
      // whose PCM is still being assembled under the existing finalize contract.
      const earlier = [...interruptionCandidates.values(), ...pendingUtterances.values()].some(pending =>
        pending.message.sessionId === next.message.sessionId &&
        interruptedResponses.get(pending.message.interruptionResponseId!) === pending.message.sessionId &&
        orderOf(pending.message) < orderOf(next.message));
      if (earlier) return;
      deferredUtterances.shift();
      submissionOrders.delete(candidateKey(next.message.interruptionResponseId!, next.message.utteranceId!));
      void processUtterance(next.message, next.recognized);
    };
    const enqueuePreservedSpeech = (key: string, pending: NonNullable<ReturnType<typeof interruptionCandidates.get>>) => {
      if (pending.disposition === "interruption" || !pending.recognized) return;
      clearTimeout(pending.commitTimer);
      interruptionCandidates.delete(key);
      abandonedInterruptions.add(key);
      while (abandonedInterruptions.size > 64) abandonedInterruptions.delete(abandonedInterruptions.values().next().value!);
      deferredUtterances.push({ message: pending.message, recognized: pending.recognized });
      if (pending.disposition === "completed") send(socket, { type: "interruption_result", responseId: pending.responseId, utteranceId: pending.message.utteranceId, confirmed: false, reason: "response_completed" });
      drainDeferredUtterances();
    };
    const settleFailedResponse = (response: ActiveResponse) => {
      // A failed stream has no response_end. Keep speech already uploaded while
      // it was active, including ASR still pending and PCM not yet finalized.
      interruptedResponses.set(response.responseId, response.sessionId);
      while (interruptedResponses.size > 64) interruptedResponses.delete(interruptedResponses.keys().next().value!);
      for (const pending of interruptionCandidates.values()) {
        if (pending.responseId !== response.responseId || pending.message.sessionId !== response.sessionId) continue;
        pending.disposition = "retained";
        clearTimeout(pending.commitTimer);
      }
      interrupt(response,true,false);
      for (const [key, pending] of interruptionCandidates) {
        if (pending.responseId === response.responseId && pending.message.sessionId === response.sessionId) enqueuePreservedSpeech(key, pending);
      }
      drainDeferredUtterances();
    };
    const abandonedInterruptions = new Set<string>();
    const candidateKey = (responseId: string, utteranceId: string) => `${responseId}:${utteranceId}`;
    const earliestInterruption = (responseId: string, sessionId: string) =>
      [...interruptionCandidates.values(), ...pendingUtterances.values()]
        .filter(pending => pending.message.interruptionResponseId === responseId && pending.message.sessionId === sessionId)
        .sort((a, b) => orderOf(a.message) - orderOf(b.message))[0];
    const confirmNextInterruption = () => {
      if (closed || !active) return;
      const first = earliestInterruption(active.responseId, active.sessionId);
      if (!first?.message.utteranceId) return;
      const key = candidateKey(active.responseId, first.message.utteranceId);
      const pending = interruptionCandidates.get(key);
      if (!pending?.recognized || pending.disposition !== "interruption" || pending.confirmed) return;
      pending.confirmed = true;
      // The acknowledgement deadline begins only when this sentence is offered.
      // Later completed ASR must wait without timing out or overtaking earlier PCM.
      pending.commitTimer = setTimeout(() => {
        if (interruptionCandidates.get(key) !== pending) return;
        abandonInterruption(pending.responseId, pending.message.utteranceId!);
        send(socket, { type: "interruption_result", responseId: pending.responseId,
          utteranceId: pending.message.utteranceId, confirmed: false, reason: "recognition_failed" });
      }, 1500);
      pending.commitTimer.unref?.();
      send(socket, { type: "interruption_result", responseId: pending.responseId,
        utteranceId: pending.message.utteranceId, confirmed: true, reason: "speech" });
    };
    const abandonInterruption = (responseId: string, utteranceId: string) => {
      const key = candidateKey(responseId, utteranceId);
      // An admitted queued sentence has already consumed its old candidate.
      // Late client timeout cleanup must neither cancel nor reorder that turn.
      if (abandonedInterruptions.has(key)) return;
      abandonedInterruptions.add(key);
      submissionOrders.delete(key);
      if (abandonedInterruptions.size > 64) abandonedInterruptions.delete(abandonedInterruptions.values().next().value!);
      const pending = interruptionCandidates.get(key);
      if (pending) { clearTimeout(pending.commitTimer); pending.controller.abort(); interruptionCandidates.delete(key); }
      const buffered = pendingUtterances.get(utteranceId);
      if (buffered?.message.interruptionResponseId === responseId) discardPendingUtterance(utteranceId);
      confirmNextInterruption();
      drainDeferredUtterances();
    };
    const cancelInterruptionCandidates = (preserveQueued = false) => {
      if (!preserveQueued) {
        deferredUtterances.length = 0;
        interruptedResponses.clear();
        for (const [id, buffered] of pendingUtterances) {
          if (buffered.message.interruptionResponseId) {
            abandonedInterruptions.add(candidateKey(buffered.message.interruptionResponseId, id));
            discardPendingUtterance(id);
          }
        }
      }
      for (const [key, pending] of interruptionCandidates) {
        if (preserveQueued && pending.disposition !== "interruption") continue;
        clearTimeout(pending.commitTimer); pending.controller.abort();
        abandonedInterruptions.add(key);
        interruptionCandidates.delete(key);
      }
      while (abandonedInterruptions.size > 64) abandonedInterruptions.delete(abandonedInterruptions.values().next().value!);
    };
    const recognizeInterruption = async (message: z.infer<typeof Utterance>) => {
      const responseId = message.interruptionResponseId!, utteranceId = message.utteranceId;
      if (!utteranceId) { discardRecognition(message); return; }
      const key = candidateKey(responseId, utteranceId);
      if (abandonedInterruptions.has(key) || interruptionCandidates.has(key)) { discardRecognition(message); return; }
      const reject = (reason: "no_speech" | "recognition_failed") => send(socket, { type: "interruption_result", responseId, utteranceId, confirmed: false, reason });
      const disposition = completedResponses.get(responseId) === message.sessionId ? "completed"
        : interruptedResponses.get(responseId) === message.sessionId && submissionOrders.has(key) ? "retained" : "interruption";
      if ((disposition === "interruption" && (active?.responseId !== responseId || active.sessionId !== message.sessionId)) || interruptionCandidates.size + deferredUtterances.length >= 4) { discardRecognition(message); reject("recognition_failed"); return; }
      const controller = new AbortController();
      const pending = { responseId, controller, message, disposition } as NonNullable<ReturnType<typeof interruptionCandidates.get>>;
      interruptionCandidates.set(key, pending);
      try {
        const speech = resolveSpeechRuntimeConfig(input.env);
        const apiKey = speech.keySource ? input.env[speech.keySource]?.trim() : undefined;
        if (!apiKey) throw new Error("语音识别尚未配置");
        const requestStartedAt = Date.now();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]);
        const recognition=await recognizeVoice(message,signal,apiKey);
        const text=recognition.text;
        if (sessionHasEnded(message.sessionId)) return;
        if (closed || controller.signal.aborted || abandonedInterruptions.has(key) || interruptionCandidates.get(key) !== pending) return;
        if (signal.aborted || (pending.disposition === "interruption" && active?.responseId !== responseId)) { interruptionCandidates.delete(key); reject("recognition_failed"); return; }
        if (!/[\p{L}\p{N}]/u.test(text)) { interruptionCandidates.delete(key); reject("no_speech"); return; }
        pending.recognized = {text,review:recognition.review,requestStartedAt,asrCompletedAt:Date.now()};
        if (pending.disposition !== "interruption") { enqueuePreservedSpeech(key, pending); return; }
        // Confirm only the oldest valid submission. The client immediately commits
        // confirmed results, so ASR completion order must never choose the turn.
        confirmNextInterruption();
      } catch {
        if (!closed && !controller.signal.aborted && interruptionCandidates.get(key) === pending) {
          interruptionCandidates.delete(key); reject("recognition_failed");
        }
      } finally {
        confirmNextInterruption();
        drainDeferredUtterances();
      }
    };

    const handleUtterance = (message: z.infer<typeof Utterance>): void => {
      if (sessionHasEnded(message.sessionId)) return;
      if (message.interruptionResponseId) { void recognizeInterruption(message); return; }
      cancelInterruptionCandidates(true);
      const searchResponse = active;
      if (searchResponse?.searchPending && searchResponse.userText && searchResponse.sessionId === message.sessionId) {
        void handleSearchFollowUp(message, searchResponse);
        return;
      }
      if(durable()&&active){deferredUtterances.push({message});return;}
      cancelFollowUpRecognition();
      void processUtterance(message);
    };

    const handleGreeting = async (message: z.infer<typeof Greeting>) => {
      cancelFollowUpRecognition();
      const stableId=durable()&&message.deliveryId?voiceResponseId(message.sessionId,'greeting:'+message.deliveryId):undefined;
      const previous=stableId?input.store.recoveryGet<VoiceRecoveryJob>('voice.job',stableId):undefined;
      if(stableId&&input.store.recoveryGet('voice.cancel',`${message.sessionId}:${stableId}`))return;
      if(previous?.status==='cancelled'||previous&&!recoverySourcesValid(input.store,previous.growthReceipt))return;
      if(previous?.status==='done'){
        void processUtterance(Utterance.parse({...message,type:'utterance',audio:'AAA=',utteranceId:'greeting:'+message.deliveryId}));return;
      }
      const preservedText=previous?.partialText??'',preservedSegments=previous?.partialSegments??[];
      const now = new Date(Date.now());
      const lastEndedAt = input.store.getLastSessionEndedAt();
      const elapsedMs = lastEndedAt ? now.getTime() - Date.parse(lastEndedAt) : undefined;
      if (elapsedMs !== undefined && elapsedMs <= 2 * 60 * 60 * 1000) {
        send(socket, { type: "status", state: "listening", reason: "greeting_cooldown" });
        return;
      }
      if (active) interrupt(active);
      const response: ActiveResponse = {
        responseId: stableId??randomUUID(),
        sessionId: message.sessionId,
        startedAt: Date.now(),
        controller: new AbortController(),
        phase: "processing",
        audioChunks: new Map(),
        spokenPrefix: "",
        assistantPersisted: false,
        finalTranscriptSent: false,
        releaseDreamHold: input.dreams.holdSession(message.sessionId),
        released: false,
        searchPending: false,
      };
      active = response;
      if(durable()){
        input.store.recoveryPut('voice.job',response.responseId,message.sessionId,{...previous,message,responseId:response.responseId,status:'running',attempt:(previous?.attempt??0)+1});
        response.assistantText=preservedText;response.assistantSegments=preservedSegments;
        for(const {value:chunk} of input.store.recoveryList<AudioChunk&{responseId:string}>('voice.chunk',message.sessionId))if(chunk.responseId===response.responseId)response.audioChunks.set(chunk.sequence,chunk);
        const playback=input.store.recoveryGet<{sequence:number;playedBytes?:number}>('voice.playback',response.responseId);if(playback)updatePlaybackProgress(response,playback.sequence,playback.playedBytes);
      }
      responses.set(response.responseId, response);
      response.growthScope = new GrowthResponseScope(() => interrupt(response));
      try {
        const speech = resolveSpeechRuntimeConfig(input.env);
        const apiKey = speech.keySource ? input.env[speech.keySource]?.trim() : undefined;
        if (!apiKey) throw new Error("尚未配置豆包语音 API Key");
        input.store.saveTurnLatency({
          responseId: response.responseId,
          sessionId: message.sessionId,
          channel: "voice",
          webSearchUsed: false,
        });
        send(socket, { type: "status", state: "thinking", stage: "memory", responseId: response.responseId });
        const historyTurns = (input.store.listRollingContextTurns ?? input.store.listContextTurns).call(input.store, message.sessionId, message.contextRounds);
        const recentUserWords = historyTurns
          .filter((turn) => turn.role === "user")
          .slice(-5)
          .map((turn) => turn.content)
          .join("；");
        const { memoryRecallMs, system } = await response.growthScope!.run(() => prepareConversationContext({
          text: promptText("greeting.recall-query", {"value1": recentUserWords || "尚无最近话题"}),
          sleepMode: message.sleepMode, signal: response.controller.signal, recall: false,
        }, contextDependencies));
        response.controller.signal.throwIfAborted();
        const recentAssistantWords = historyTurns
          .filter((turn) => turn.role === "assistant")
          .slice(-5)
          .map((turn) => `- ${assistantTurnToModelText(turn.content, turn.segments, turn.playback)}`)
          .join("\n");
        const greetingTimeContext = [
          promptText("greeting.voice.02"),
          promptText("greeting.voice.03", { "now_toISOString": now.toISOString() }),
          lastEndedAt
            ? promptText("greeting.previous-call", {"value1": lastEndedAt, "value2": new Date(lastEndedAt).toLocaleString("zh-CN"), "value3": elapsedMs, "value4": Math.floor(elapsedMs! / 60_000)})
            : promptText("greeting.voice.04"),
          promptText("greeting.voice.05"),
          promptText("greeting.voice.06"),
          promptText("greeting.voice.07"),
        ].join("\n");
        const greetingSystem = system + promptText("greeting.voice.08", { "greetingTimeContext": greetingTimeContext, "JSON_stringify_conversationHistory_historyTurns": JSON.stringify(conversationHistory(historyTurns)) });
        const userPrompt = [
          // Timing must reach the suffix editor too; it never receives persona/system text.
          JSON.stringify({kind:'greeting_connection_timing',now:now.toISOString(),lastEndedAt:lastEndedAt??null,
            elapsedMs:elapsedMs??null,currentUserState:'unknown',meaning:'仅为通话间隔，不代表睡眠时长、当前情绪或已醒'}),
          promptText("greeting.voice.09"),
          promptText("greeting.voice.10"),
          promptText("greeting.voice.11"),
          promptText("greeting.voice.12"),
          promptText("greeting.voice.13"),
          recentAssistantWords || promptText("greeting.voice.14"),
          promptText("greeting.voice.15"),
        ].join("\n");
        send(socket, { type: "status", state: "thinking", stage: "generate", responseId: response.responseId });
        const modelOpenedAt = Date.now();
        const chat = await withUsageContext({trigger:'greeting',sessionId:message.sessionId,traceId:response.responseId},()=>openChatStream({
          retrievalMode: voiceEngine === 'livekit' ? 'preflight' : undefined,
          preflightPlanner: input.preflightPlanner,
          groundedReply: voiceEngine === 'livekit',
          requested: message.provider,
          system: greetingSystem+(preservedText?`\n此前开场白因服务重启暂停，原文已保留：${JSON.stringify(preservedText)}。仅继续其后内容，不重复开场或改写原文，已经说完时自然简短收尾。`:''),
          responseId: response.responseId,
          // Both generation and its editor need the same dated user evidence.
          history: conversationHistory(historyTurns).filter(turn=>turn.role==='user').map(turn=>({...turn,
            content:JSON.stringify({kind:'historical_user_statement',text:turn.content,createdAt:turn.createdAt,currentState:'unknown'}),
          })),
          user: userPrompt,
          agent: { greeting: true },
          webSearch: false,
          env: input.env,
          signal: response.controller.signal,
        }));
        let firstDeltaAt: number | undefined;
        let firstAudioAt: number | undefined;
        let speaking = false;
        let audioSequence = Math.max(-1,...response.audioChunks.keys())+1;
        let synthesizedOffset=previous?.synthesizedOffset??0;
        const renderOptions:Parameters<typeof renderVoiceReply>[0]={
          deltas: chat.deltas,
          signal: response.controller.signal,
          onFirstDelta: () => { firstDeltaAt ||= Date.now(); },
          onTextDelta: (_delta, text, segments) => {
            response.growthScope?.check();
            response.controller.signal.throwIfAborted();
            response.assistantText = preservedText+text;
            response.assistantSegments = coalesceAssistantSegments([...preservedSegments,...segments]);
            saveJob(response.responseId,{partialText:response.assistantText,partialSegments:response.assistantSegments,growthReceipt:response.growthScope?.receipt()});
            send(socket, {
              type: "transcript",
              role: "assistant",
              text:response.assistantText,
              segments:response.assistantSegments,
              final: false,
              responseId: response.responseId,
            });
          },
          synthesize: (text, signal, voiceContext) => {
            send(socket, { type: "status", state: "thinking", stage: "tts", responseId: response.responseId });
            return usageVoiceSynthesis({env:input.env,text,voiceContext,signal},{trigger:'greeting',stage:'tts.greeting',sessionId:message.sessionId,responseId:response.responseId,traceId:response.responseId});
          },
          onSegmentEvent: (event) => {
            input.store.appendTtsSegmentLog?.({ responseId: response.responseId, ...event });
            if(durable()&&event.event==='complete'&&event.text){const at=(response.assistantText??'').indexOf(event.text,synthesizedOffset);if(at>=0){synthesizedOffset=at+event.text.length;saveJob(response.responseId,{synthesizedOffset});}}
          },
           onAudio: async ({ audio, text, sequence: segmentSequence, chunkSequence, sourceOffsets, readyAtMs, synthesisWaitMs }) => {
            if (!firstAudioAt) {
              firstAudioAt = Date.now();
              send(socket, {
                type: "metrics",
                asrMs: 0,
                modelFirstTokenMs: firstDeltaAt ? firstDeltaAt - modelOpenedAt : undefined,
                firstAudioMs: firstAudioAt - response.startedAt,
                endToFirstAudioMs: firstAudioAt - response.startedAt,
              });
            }
            if (!speaking) {
              speaking = true;
              send(socket, { type: "status", state: "speaking", stage: "playback", responseId: response.responseId });
            }
            if (audio.length % 2) throw new Error('TTS PCM is not sample aligned');
            // A provider may coalesce a very large chunk; split before applying
            // the same window used for normal small streaming packets.
            for (let offset = 0; offset < audio.length; offset += 48000) {
              const part = audio.subarray(offset, offset + 48000);
              await waitForPlaybackCapacity(response, part.length);
            response.audioChunks.set(audioSequence, {
              sequence: audioSequence,
              segmentSequence,
              chunkSequence,
              text,
              bytes: part.byteLength,
              sourceOffsets,
            });
            if(durable())input.store.recoveryPut('voice.chunk',`${response.responseId}:${String(audioSequence).padStart(12,'0')}`,response.sessionId,{...response.audioChunks.get(audioSequence),responseId:response.responseId},true);
            send(socket, {
              type: "audio",
              audio: part.toString("base64"),
              format: "pcm_s16le",
              sampleRate: 24_000,
              sequence: audioSequence,
              segmentSequence,
              chunkSequence,
              responseId: response.responseId,
              serverAudioReadyMs: readyAtMs,
              serverSynthesisWaitMs: offset === 0 ? synthesisWaitMs : 0,
            });
            audioSequence += 1;
            }
          },
        };
        const missing=preservedText.slice(synthesizedOffset);if(missing.trim())await renderVoiceReply({...renderOptions,deltas:singleVoiceDelta(missing),onTextDelta:undefined});
        const reply=await renderVoiceReply(renderOptions);
        if ((!reply.text || !reply.segments)&&!preservedText) throw new Error("没有生成可播放的开场白");
        response.controller.signal.throwIfAborted();
        response.assistantText = preservedText+reply.text;
        response.assistantSegments = coalesceAssistantSegments([...preservedSegments,...(reply.contentSegments??[])]);
        input.store.saveTurnLatency({
          responseId: response.responseId,
          sessionId: message.sessionId,
          channel: "voice",
          provider: chat.provider,
          memoryRecallMs,
          modelOpenMs: firstDeltaAt ? firstDeltaAt - modelOpenedAt : undefined,
          modelFirstTokenMs: firstDeltaAt ? firstDeltaAt - modelOpenedAt : undefined,
          firstTextSentMs: firstDeltaAt ? firstDeltaAt - response.startedAt : undefined,
          ttsFirstAudioMs: firstAudioAt ? firstAudioAt - response.startedAt : undefined,
          totalMs: Date.now() - response.startedAt,
          webSearchUsed: false,
        });
        response.phase = "awaiting_playback";
        if(durable()){
          input.store.appendTurn(response.sessionId,'assistant',response.assistantText,response.assistantSegments,{interrupted:false,incomplete:true,spokenPrefix:response.spokenPrefix},response.responseId,response.growthScope?.receipt());response.assistantPersisted=true;
          saveJob(response.responseId,{status:'done',partialText:response.assistantText,partialSegments:response.assistantSegments,growthReceipt:response.growthScope?.receipt()});
        }
        send(socket, { type: "response_end", responseId: response.responseId });
      } catch (error) {
        if (isAbortError(error)) return;
        if(scheduleResponseRetry(response,error,()=>{void handleGreeting(message);} ))return;
        saveJob(response.responseId,{status:'failed'});
        send(socket, {
          type: "error",
          code: "speech_error",
          message: describeSpeechError(error),
          responseId: response.responseId,
        });
        if (active === response) settleFailedResponse(response);
      } finally {
        if (!retrying.has(response.responseId)&&active === response && response.phase !== "awaiting_playback") {
          active = undefined;
          responses.delete(response.responseId);
          release(response);
          send(socket, { type: "status", state: "listening" });
        }
      }
    };

    const finalizePendingUtterance = (utteranceId: string, sessionId: string, endedAt?: number): void => {
      if (sessionHasEnded(sessionId)) return;
      const pending = pendingUtterances.get(utteranceId);
      if (!pending || pending.message.sessionId !== sessionId) return;
      pendingUtterances.delete(utteranceId);
      const audio = Buffer.concat(pending.chunks);
      recognitionStreams.get(streamKey(pending.message))?.end();
      if (!audio.length) return;
      handleUtterance({
        ...pending.message,
        audio: audio.toString("base64"),
        endedAt: endedAt ?? pending.endedAt,
        finalize: true,
      });
    };
    const queueUtterance = (message: z.infer<typeof Utterance>): void => {
      if (sessionHasEnded(message.sessionId)) return;
      const audio = Buffer.from(message.audio, "base64");
      if (!audio.length || audio.length % 2 || audio.length > maxAudioBytes) throw new Error("语音数据无效或过长，请分段重试");
      if (!message.utteranceId) {
        handleUtterance(message);
        return;
      }
      if (message.interruptionResponseId) {
        const key = candidateKey(message.interruptionResponseId, message.utteranceId);
        if (abandonedInterruptions.has(key)) return;
        // After commit only identities reserved by pre-commit PCM may continue.
        if (interruptedResponses.has(message.interruptionResponseId) && !submissionOrders.has(key)) return;
        if (!submissionOrders.has(key)) submissionOrders.set(key, ++submissionSequence);
        if (submissionOrders.size > 64) {
          for (const reserved of submissionOrders.keys()) {
            if (interruptionCandidates.has(reserved)
              || [...pendingUtterances.values(), ...deferredUtterances].some(item => candidateKey(item.message.interruptionResponseId!, item.message.utteranceId!) === reserved)) continue;
            submissionOrders.delete(reserved);
            if (submissionOrders.size <= 64) break;
          }
        }
      }
      const existing = pendingUtterances.get(message.utteranceId);
      if (existing && existing.message.sessionId !== message.sessionId) throw new Error('语音片段不属于同一通话');
      if (existing && !message.append) discardPendingUtterance(message.utteranceId);
      const buffered = [...pendingUtterances.values()].reduce((total, item) => total + item.chunks.reduce((sum, chunk) => sum + chunk.length, 0), 0);
      if ((!existing && pendingUtterances.size >= 4) || buffered + audio.length > maxAudioBytes) {
        clearPendingUtterances();
        throw new Error("待处理语音过长，请分段重试");
      }
      const pending = existing && message.append
        ? existing
        : { message, chunks: [] as Buffer[], endedAt: undefined as number | undefined };
      pending.chunks.push(audio);
      pending.endedAt = message.endedAt ?? pending.endedAt;
      pendingUtterances.set(message.utteranceId, pending);
      if (voiceEngine === 'livekit') {
        try {
          const key = streamKey(message);
          let stream = recognitionStreams.get(key);
          if (!stream) { stream = createRecognitionStream(message); recognitionStreams.set(key, stream); }
          stream.write(audio);
        } catch (error) { discardPendingUtterance(message.utteranceId); throw error; }
      }
      if (message.finalize) finalizePendingUtterance(message.utteranceId, message.sessionId, message.endedAt);
    };

    socket.on('recovery_resume',(job:VoiceRecoveryJob)=>{
      if(!['running','done'].includes(job.status)||sessionHasEnded(job.message.sessionId))return;
      if(job.message.type==='greeting'){void handleGreeting(Greeting.parse(job.message));return;}
      const source=job.message.audioArchived?input.store.recoveryVoiceSource(job.message.sessionId,job.responseId):undefined;
      const message=source?{...job.message,audio:gunzipSync(Buffer.from(source.review.audioGzipBase64,'base64')).toString('base64')}:job.message;
      const recognized=source?{...job.recognized as object,...source}:job.recognized;
      void processUtterance(Utterance.parse(message),recognized as Parameters<typeof processUtterance>[1]);
    });
    socket.on('recovery_reset_input',()=>clearPendingUtterances());
    socket.on('recovery_complete',(responseId:string)=>{
      const job=input.store.recoveryGet<VoiceRecoveryJob>('voice.job',responseId);
      if(!job||job.message.sessionId!==recovery?.sessionId||job.status!=='done'||!job.partialText||!recoverySourcesValid(input.store,job.growthReceipt))return;
      if(input.store.recoveryGet('voice.completed',responseId)){input.store.recoveryCompactVoiceOutput(job.message.sessionId,responseId);return;}
      const sessionId=job.message.sessionId,text=job.partialText;
      input.store.appendTurn(sessionId,'assistant',text,job.partialSegments,{interrupted:false,incomplete:false,spokenPrefix:text},responseId,job.growthReceipt);
      input.store.updateVoicePlayback(sessionId,responseId,{interrupted:false,incomplete:false,spokenPrefix:text});
      input.store.growth?.confirmVoicePlayback(sessionId,responseId);
      const userText=(job.recognized as {text?:string}|undefined)?.text;
      // ensureTurnMemory persists its own idempotent response receipt before
      // returning a promise; replay therefore cannot duplicate memory writes.
      if(userText&&input.memory.ensureTurnMemory)void input.memory.ensureTurnMemory({sessionId,responseId,userText,assistantText:text,turns:input.store.listSessionTurns(sessionId)}).catch(()=>undefined);
      input.store.recoveryPut('voice.completed',responseId,sessionId,{completed:true});
      input.store.recoveryCompactVoiceOutput(sessionId,responseId);
    });
    socket.on("message", (raw) => {
      try {
        const payload = JSON.parse(raw.toString());
        if (payload?.type === 'session_attach') {
          const message = SessionAttach.parse(payload);
          recordCallDiagnostics(input.store,message.diagnostics,{sessionId:message.sessionId});
          const ended = Boolean(input.store.getSession?.(message.sessionId)?.endedAt);
          if (!ended) { attachedSession=message.sessionId; if(!durable()||recovery?.transport)input.onSession?.(message.sessionId, recovery?.transport??socket); }
          recordCallDiagnostics(input.store,[{event:'session_attached',timestamp:Date.now(),call:message.sessionId,code:ended?'ended':'attached'}]);
          send(socket, {type:'session_attached',sessionId:message.sessionId,status:ended?'ended':'attached',playbackGapDiagnostics:true});
          return;
        }
        if (payload?.type === 'call_diagnostics') {
          if (attachedSession && !sessionHasEnded(attachedSession) && Array.isArray(payload.diagnostics)) {
            const gaps = payload.diagnostics.slice(-8).filter((entry: unknown) =>
              typeof entry === 'object' && entry !== null && 'event' in entry && entry.event === 'playback_gap');
            recordCallDiagnostics(input.store, gaps, {sessionId: attachedSession});
          }
          return;
        }
        if (payload?.type === "interrupt") {
          const message = Interrupt.parse(payload);
          cancelInterruptionCandidates();
          cancelFollowUpRecognition();
          if (active?.responseId === message.responseId) interrupt(active);
          return;
        }
        if (payload?.type === "interruption_abandon" || payload?.type === "interruption_commit") {
          const message = InterruptionDecision.parse(payload);
          if (message.type === "interruption_abandon") { abandonInterruption(message.responseId,message.utteranceId); return; }
          const key = candidateKey(message.responseId,message.utteranceId);
          const pending = interruptionCandidates.get(key);
          if (!pending?.recognized || !pending.confirmed || pending.disposition !== "interruption"
            || abandonedInterruptions.has(key) || active?.responseId !== message.responseId
            || earliestInterruption(message.responseId, pending.message.sessionId) !== pending) return;
          clearTimeout(pending.commitTimer); interruptionCandidates.delete(key);
          submissionOrders.delete(key);
          const recognized = pending.recognized;
          interruptedResponses.set(message.responseId, pending.message.sessionId);
          while (interruptedResponses.size > 64) interruptedResponses.delete(interruptedResponses.keys().next().value!);
          // Consume only the acknowledged sentence. Other submitted sentences
          // become autonomous queued turns; they never interrupt the new answer.
          for (const other of interruptionCandidates.values()) {
            if (other.responseId !== message.responseId || other.message.sessionId !== pending.message.sessionId) continue;
            other.disposition = "retained";
            clearTimeout(other.commitTimer);
          }
          cancelFollowUpRecognition();
          void processUtterance(pending.message,recognized);
          for (const [otherKey, other] of interruptionCandidates) enqueuePreservedSpeech(otherKey, other);
          return;
        }
        if (payload?.type === "playback_progress") {
          const message = PlaybackProgress.parse(payload);
          const response = responses.get(message.responseId);
           if (response) updatePlaybackProgress(response, message.sequence, message.playedBytes);
          return;
        }
        if (payload?.type === "playback_complete") {
          const message = PlaybackComplete.parse(payload);
          if (
            active?.responseId === message.responseId &&
            active.phase === "awaiting_playback" &&
            active.assistantText
          ) {
            const completed = active;
            if (!completed.growthScope?.check() && completed.controller.signal.aborted) return;
            const completedText = completed.assistantText;
            if (!completedText) return;
            if (!completed.assistantPersisted) {
              input.store.appendTurn(completed.sessionId, "assistant", completedText, completed.assistantSegments, undefined, completed.responseId, completed.growthScope?.receipt());
              input.store.growth?.confirmVoicePlayback(completed.sessionId,completed.responseId);
              if(!durable())observeResponseMemory(completed,completedText);
              completed.assistantPersisted = true;
            }
            if(durable()){
              input.store.updateVoicePlayback(completed.sessionId,completed.responseId,{interrupted:false,incomplete:false,spokenPrefix:completedText});
              input.store.growth?.confirmVoicePlayback(completed.sessionId,completed.responseId);
            }
            completed.finalTranscriptSent = true;
            send(socket, {
              type: "transcript",
              role: "assistant",
              text: completedText,
              segments: completed.assistantSegments,
              final: true,
              responseId: completed.responseId,
            });
            active = undefined;
            completedResponses.set(completed.responseId, completed.sessionId);
            while (completedResponses.size > 64) completedResponses.delete(completedResponses.keys().next().value!);
            responses.delete(completed.responseId);
            updatePlaybackProgress(completed, Math.max(...completed.audioChunks.keys(), -1));
            release(completed);
            send(socket, { type: "status", state: "listening" });
            for (const [key, pending] of interruptionCandidates) {
              if (pending.responseId !== completed.responseId || pending.message.sessionId !== completed.sessionId) continue;
              pending.disposition = "completed";
              enqueuePreservedSpeech(key, pending);
            }
            drainDeferredUtterances();
          }
          return;
        }
        if (payload?.type === "playback_started") {
          const message = PlaybackStarted.parse(payload);
          if (active?.responseId === message.responseId) {
            active.firstPlaybackMs ??= Math.max(0, Date.now() - active.startedAt);
            active.clientSpeechEndToPlaybackMs ??= message.clientSpeechEndToPlaybackMs;
            active.clientPlaybackEvidence ??= message.clientPlaybackEvidence;
            input.store.updateTurnLatencyClient(message.responseId, {
              firstPlaybackMs: active.firstPlaybackMs,
              clientSpeechEndToPlaybackMs: active.clientSpeechEndToPlaybackMs,
              clientPlaybackEvidence: active.clientPlaybackEvidence,
            });
          }
          return;
        }
        if (payload?.type === "utterance_finalize") {
          const message = UtteranceFinalize.parse(payload);
          finalizePendingUtterance(message.utteranceId, message.sessionId, message.endedAt);
          return;
        }
        if (payload?.type === "greeting") {
          cancelInterruptionCandidates();
          const message = Greeting.parse(payload);
          if (input.store.getSession?.(message.sessionId)?.endedAt) {
            send(socket,{type:'session_attached',sessionId:message.sessionId,status:'ended'});return;
          }
          attachedSession=message.sessionId;
          input.onSession?.(message.sessionId, recovery?.transport??socket);
          void handleGreeting(message);
          return;
        }
        const message = Utterance.parse(payload);
        if (input.store.getSession?.(message.sessionId)?.endedAt) {
          send(socket,{type:'session_attached',sessionId:message.sessionId,status:'ended'});return;
        }
        attachedSession=message.sessionId;
        input.onSession?.(message.sessionId, recovery?.transport??socket);
        queueUtterance(message);
      } catch (error) {
        if(durable()){recovery!.emit('recovery_business_error',error);return;}
        send(socket, {
          type: "error",
          code: "speech_error",
          message: describeSpeechError(error),
        });
      }
    });
    socket.on("close", (code: number) => {
      recordCallDiagnostics(input.store,[{event:'ws_closed',timestamp:Date.now(),wsCode:code,call:attachedSession}]);
      closed = true;
      for(const timer of retryTimers)clearTimeout(timer);retryTimers.clear();retrying.clear();
      cancelInterruptionCandidates();
      cancelFollowUpRecognition();
      clearPendingUtterances();
      if(active&&durable()){
        active.controller.abort(new DOMException('语音投递暂停，保留持久任务','AbortError'));release(active);active=undefined;
      } else if (active) interrupt(active, false);
    });
  };
  installVoiceRecovery(wss,input.store,startVoiceSession);
  return wss;
}

function isAbortError(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && (("name" in error && error.name === "AbortError")
      || ("code" in error && (error.code === "cancelled" || error.code === "deadline"))),
  );
}

/** Generator bodies execute at next(), so creating one inside ALS is insufficient. */
async function* usageVoiceSynthesis(input:Parameters<typeof synthesizeConfiguredSpeech>[0],context:import('./usage.js').UsageContext):AsyncGenerator<Buffer>{
 const iterator=synthesizeConfiguredSpeech({...input,hedgeFirstChunk:true});
 try{while(true){const next=await withUsageContext(context,()=>iterator.next());if(next.done)return;yield next.value;}}finally{await withUsageContext(context,()=>iterator.return(undefined));}
}
