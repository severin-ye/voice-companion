import { CompanionGrowth } from './growth/service.js';
import { MemorySyncService, MemorySyncRequestError } from "./memory-sync.js";
import {memoryListResponse} from './memory/list-response.js';
import { IndependentStoreImportService, IndependentStoreImportError } from './independent-store-import.js';
import {SpeechSettings, installSpeechSettingsRoutes} from './speech-settings.js';
import {PromptManagement,installPromptManagementRoutes} from './prompt-management.js';
import {setPromptOverrideReader} from '../shared/prompt-runtime.js';
import {buildAgentInstructions} from './agent/conversation.js';
import {createCapabilities} from './agent/capabilities.js';
import {ToolRegistry} from './agent/tool-registry.js';
import {appendLocalClockContext} from '../shared/local-clock.js';
import { OwnerPromptStore } from './owner-prompt.js';
import { installRecognitionVocabularyRoutes } from './asr-context.js';
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { MemorySnapshotService, MemorySnapshotBusyError } from "./memory-snapshot.js";
import { ChatBody } from './chat-request.js';
import { RecoverableChat, conversationRecoveryLimits } from './conversation-recovery.js';
import {installRecoverySettingsRoutes} from './conversation-recovery-settings.js';
import {callDiagnosticResponseKey,readCallDiagnostics,recordCallDiagnostics} from './call-diagnostics.js';
import { EasyTierRuntime } from './easytier-runtime.js';
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import {NativeCueOutput} from "./native-cue-output.js";
import {assessMemoryAcknowledgement} from "./memory-ack-policy.js";
import { conversationHistory } from "./conversation-context.js";
import express from "express";
import { z } from "zod";
import {
  resolveMemoryRuntimeConfig,
  resolveRuntimeConfig,
  resolveSpeechRuntimeConfig,
} from "../shared/config.js";
import { resolvePrivateEnvPath } from "../shared/credentials.js";
import { buildSystemContext } from "../shared/persona.js";
import { parsePersonaCards, serializePersonaCards } from "../shared/persona-cards.js";
import { completeChatAsStream, openChatStream } from "./chat.js";
import { runChatTurn, type ChatTurnDependencies } from "./chat-turn.js";
import { SumoerMemory, MemoryRuleRejectionError } from "./memory.js";
import { DreamCoordinator } from "./dream.js";
import { ExplicitMemoryCoordinator } from "./explicit-memory.js";
import { spaFallbackPath } from "./routing.js";
import { ConversationStore, EditablePersonaStore } from "./store.js";
import { attachVoiceServer } from "./voice.js";
import { prepareVoiceEngine, resolveVoiceEngine } from './voice/engine.js';
import { installDeviceLinkRoutes } from './device-links.js';
import { createDataIdentity } from "../shared/runtime-identity.js";
import { LanHost, installLanHostControls } from "./lan-host.js";
import { LanCallTracker, trackVoiceSocket } from "./lan-sessions.js";
import { createAccessPolicy, installAccess, isLocalControlRequest } from "./access.js";
import { resolveServerRuntime } from "./runtime-config.js";
import {UsageLedger,setUsageLedger,withUsageContext} from './usage.js';
import {installUsageRoutes} from './usage-routes.js';
import {MemoryHistoryRecheck,installMemoryHistoryRecheckRoutes} from './memory-history-recheck.js';
import {startUsageBalanceMonitor} from './usage-balance.js';

// Standalone startup has already parsed and validated its complete environment.
// Re-reading the original file could undo its data-path and runtime-mode pins.
if (process.env.SUMOER_RUNTIME_MODE !== 'server') await import('dotenv/config');

const protectedRuntimeEnv = Object.fromEntries(
  [
    "SUMOER_APP_ROOT",
    "SUMOER_DATA_DIR",
    "SUMOER_ENV_PATH",
    "SUMOER_MEM0_HISTORY",
    "SUMOER_MEM0_VECTORS",
    "SUMOER_PORT",
    "SUMOER_INSTANCE_TOKEN",
    "SUMOER_ACCESS_TOKEN",
    "SUMOER_LAN_ENABLED", "SUMOER_TRUSTED_ORIGINS", "SUMOER_LISTEN_HOST",
    "SUMOER_RUNTIME_MODE",
    "SEARXNG_BASE_URL",
    "SUMOER_DIAGNOSTICS_DIR", "SUMOER_APP_VERSION",
    "SUMOER_DATA_IDENTITY", "SUMOER_STORE_ID", "SUMOER_USER_DATA_ROOT",
  ]
    .map((key) => [key, process.env[key]])
    .filter((entry): entry is [string, string] => entry[1] !== undefined),
);
const root = resolve(process.env.SUMOER_APP_ROOT || process.cwd());
const envPath = resolvePrivateEnvPath(process.env);
if (process.env.SUMOER_RUNTIME_MODE !== 'server' && existsSync(envPath)) {
  const dotenv = await import("dotenv");
  dotenv.config({ path: envPath, override: true });
  Object.assign(process.env, protectedRuntimeEnv);
}

const serverRuntime = resolveServerRuntime(process.env);
const dataDir = resolve(root, process.env.SUMOER_DATA_DIR || "data");
const dataIdentity = createDataIdentity(dataDir);
const startedAt = new Date().toISOString();
const personaPath = join(root, "config", "persona", "sumoer.md");
const seedPath = join(root, "config", "memory", "initial-memory.txt");
const store = new ConversationStore(join(dataDir, "conversations.db"));
const speechSettings = new SpeechSettings(store, process.env, () => Math.max((voiceServer?.clients.size ?? 0) + (lanVoice?.clients.size ?? 0), lanSessions.count()));
let usageLedger:UsageLedger|undefined;
try{usageLedger=new UsageLedger(join(dataDir,'usage.sqlite'));setUsageLedger(usageLedger);}
catch{console.warn('用量账本暂不可写；业务继续运行，费用记录不完整');}
const usageBalances=usageLedger?startUsageBalanceMonitor(usageLedger,process.env):undefined;
const ownerPrompt = new OwnerPromptStore(store);
const legacyConversations = process.env.SUMOER_LEGACY_CONVERSATIONS?.trim();
if (legacyConversations) {
  const migrated = store.importLegacyDatabase(legacyConversations);
  console.log(`旧对话迁移：新增 ${migrated.imported} 条，跳过 ${migrated.skipped} 条`);
}
const memory = new SumoerMemory(store, seedPath, process.env);
const dreams = new DreamCoordinator(store, memory);
const explicitMemories = new ExplicitMemoryCoordinator(store, memory);
const persona = new EditablePersonaStore(personaPath, join(dataDir, "persona.md"));
const growth = new CompanionGrowth(store, () => persona.read(), process.env);
memory.growth = growth;
const runGrowth = () => { void growth.resume().catch(() => console.warn('成长队列暂未恢复')); };
const promptManagement = new PromptManagement({
  store,storeId:process.env.SUMOER_STORE_ID || dataIdentity,
  activeCalls:()=>Math.max((voiceServer?.clients.size??0)+(lanVoice?.clients.size??0),lanSessions.count()),
  persona:()=>persona.read(),ownerPrompt:()=>ownerPrompt.read(),standing:()=>memory.getStandingContext(),
  withBarrier:action=>memory.withSnapshotBarrier(action),
  context:()=>({
    system:appendLocalClockContext(`${appendLocalClockContext(buildSystemContext({persona:persona.read(),ownerPrompt:ownerPrompt.read().text,standing:memory.getStandingContext(),sleepMode:false,memoryQueryMode:'on-demand'}))}\n\n${buildAgentInstructions(true)}`),
    tools:new ToolRegistry(createCapabilities({env:process.env,capabilities:{queryMemory:async()=>({status:'empty'})},webSearch:true,sources:[],onSearch:()=>{},onPage:()=>{}})).definitions(),
    dynamicNotes:['这是当前服务的日常模式system与工具定义预览，不会调用模型。','具体轮次还会加入当轮记忆保存回执、历史对话、当前消息及实际工具结果；这些动态资料不复制为提示词模板。','常驻人格与关系画像沿用已审核记忆来源；请在记忆页维护对应记录。'],
  }),
});
setPromptOverrideReader(id=>promptManagement.override(id));
const memoryBackups = new MemorySnapshotService({
  store, dataDir, personaPath: join(dataDir, 'persona.md'),
  storeId: process.env.SUMOER_STORE_ID || dataIdentity,
  dataIdentity, appVersion: process.env.SUMOER_APP_VERSION || 'development',
  env: process.env, memoryAvailable: memory.available,
  withSnapshotBarrier: action => memory.withSnapshotBarrier(action),
});
const memorySync = new MemorySyncService({store, memory, persona, storeId: process.env.SUMOER_STORE_ID || dataIdentity, dataIdentity});
const independentImports = new IndependentStoreImportService(store,memory);
const app = express();
const cueExecutableRoot=root.endsWith(".asar")?`${root}.unpacked`:root;
const nativeCues=new NativeCueOutput({executable:join(cueExecutableRoot,"desktop","audio-cue-helper.exe"),assetDirectory:join(root,"dist","voice-cues")});
const port = Number(process.env.SUMOER_PORT || 8787);
const accessToken = serverRuntime.accessToken;
const access = createAccessPolicy(accessToken, port, process.env);

function requestAbortSignal(request: { once: (event: string, listener: () => void) => void }, response: { once: (event: string, listener: () => void) => void; writableEnded: boolean }): AbortSignal {
  const controller = new AbortController();
  request.once("aborted", () => controller.abort(new DOMException("client disconnected", "AbortError")));
  response.once("close", () => {
    if (!response.writableEnded) controller.abort(new DOMException("client disconnected", "AbortError"));
  });
  return controller.signal;
}

// Upgrade the authoritative record before any writer or recalled portrait can run.
// A failed upgrade must not silently accept writes against only the old index.
if (memory.available) {
  await memory.upgradeLegacyMemoryRecords();
}
// Recovery and seed probing depend on remote providers. Keep that ordered work
// in the background so offline users can still open their existing local data.
void withUsageContext({trigger:'startup',stage:'memory.recovery',traceId:randomUUID()},async () => {
  if (memory.available) {
    await memory.resumePendingMemoryMutations();
    await memory.resumePendingTurnMemories();
  }
  await memory.initializeSeed();
}).catch((error) => {
  console.warn(`记忆恢复暂未完成：${error instanceof Error ? error.message : String(error)}`);
});
dreams.resumePending();
runGrowth();
explicitMemories.resumePending();

app.use(express.json({ limit: "1mb" }));
const voiceDependencies = { onGrowthTurn:runGrowth, env: process.env, getPersona: () => persona.read(),getOwnerPrompt:()=>ownerPrompt.read().text, memory, store, dreams, explicitMemories };
const lanSessions = new LanCallTracker({
  graceMs: ()=>conversationRecoveryLimits.disconnectedGraceMs,
  load: () => { try { const ids: unknown = JSON.parse(store.getState('lan.active.sessions.v1') || '[]'); return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []; } catch { return []; } },
  save: ids => store.setState('lan.active.sessions.v1', JSON.stringify(ids)),
  isEnded: id => Boolean(store.getSession(id)?.endedAt),
  end: async id => { await dreams.endAndDream(id, 'manual'); },
});
let lanVoice: ReturnType<typeof attachVoiceServer> | undefined;
const lanHost = new LanHost({ app, dataDir,
  ...(process.env.SUMOER_RUNTIME_MODE === 'desktop' ? { deviceState: {
    load: () => store.getState('phone.devices.v1') ?? undefined,
    save: (value: string) => store.setState('phone.devices.v1', value),
    onTakeover: async () => {
      // Revoke transport first so an old phone cannot continue sending while
      // the existing idempotent session coordinator finalizes its conversation.
      lanHost.disconnectPhone();
      for (const socket of lanVoice?.clients ?? []) socket.terminate();
      await Promise.all(lanSessions.snapshot().map(({id}) => dreams.endAndDream(id, 'manual')));
    },
  } } : {}),
  automaticTransport: process.platform === 'win32' && process.env.SUMOER_RUNTIME_MODE === 'desktop',
  ...(process.env.SUMOER_RUNTIME_MODE === 'desktop' ? { remote: new EasyTierRuntime(resolve(process.env.SUMOER_EASYTIER_ROOT || resolve(root, 'vendor/easytier/windows'), 'easytier-core.exe'), resolve(dataDir, 'easytier')) } : {}),
  activeCalls: () => {
    return Math.max(lanVoice?.clients.size ?? 0, lanSessions.count());
  },
  sessions: () => lanSessions.snapshot(),
  voiceClients: () => lanVoice?.clients.size ?? 0,
  attachVoice: (server, authorize) => {
    lanVoice = attachVoiceServer({ ...voiceDependencies, server, authorize,
      onSession: (id, socket) => { lanSessions.session(id, socket); },
    });
    lanVoice.on('connection', socket => trackVoiceSocket(socket, lanSessions));
  },
});
// Retire a pre-upgrade phone's already-open socket before its first durable
// replacement is enrolled; new selections use DeviceLinks' serialized fence.
app.post('/api/device/enroll', async (request, response, next) => {
  if (!lanHost.devices || lanHost.devices.hasDevices() || !lanHost.bootstrapAllowed(request)) { next(); return; }
  try {
    lanHost.disconnectPhone(request.socket);
    for (const socket of lanVoice?.clients ?? []) socket.terminate();
    await Promise.all(lanSessions.snapshot().map(({id}) => dreams.endAndDream(id, 'manual')));
    next();
  } catch { response.status(503).json({error:'旧连接正在结束，请稍后重试'}); }
});
if (lanHost.devices) installDeviceLinkRoutes(app, lanHost.devices, {
  bootstrapAllowed: lanHost.bootstrapAllowed,
  boundaryAllowed: lanHost.boundaryAllowed,
  localAllowed: request => process.env.SUMOER_RUNTIME_MODE === 'desktop' && isLocalControlRequest(request) && access.authorized(request),
});
installAccess(app, access, accessToken, lanHost.accessFor);
installRecoverySettingsRoutes(app,store);
installSpeechSettingsRoutes(app, speechSettings);
installPromptManagementRoutes(app, promptManagement);
if(usageLedger)installUsageRoutes(app,usageLedger);
else app.get(/^\/api\/usage\/(events|summary|catalog|balances)$/u,(_request,response)=>response.status(503).json({error:'Usage ledger unavailable',recordingComplete:false}));
app.get('/api/usage/runtime',(_request,response)=>{
 response.setHeader('Cache-Control','no-store');
 const saved=store.getState('sumoer.memory-consolidation.v1');let consolidation:unknown=null;
 try{const generation=JSON.parse(saved||'null')?.generation;if(generation){const members=generation.members||[],items=generation.items||[];consolidation={generationId:generation.id,totalRecords:members.length,pendingRecords:members.filter((m:{outcome:string})=>m.outcome==='pending').length,errorRecords:members.filter((m:{outcome:string})=>m.outcome==='error').length,heldRecords:members.filter((m:{outcome:string})=>m.outcome==='held').length,deepReviewedRecords:members.filter((m:{deepReviewed?:boolean})=>m.deepReviewed).length,paused:generation.paused,groups:items.length};}}catch{consolidation={error:'checkpoint-unavailable'};}
 response.json({schemaVersion:1,observedAt:new Date().toISOString(),consolidation,balanceMonitor:usageBalances?.status()??{error:'ledger-unavailable'},historyNotice:'费用明细从本版启用记录时开始；旧梦境事件不代表模型调用次数或账单。'});
});
// Static page contains no private data; every data request uses the existing access boundary.
app.use('/usage',express.static(join(root,'web','usage'),{index:'index.html',setHeaders:response=>{
 response.setHeader('Cache-Control','no-store');response.setHeader('X-Content-Type-Options','nosniff');response.setHeader('Content-Security-Policy',"default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
}}));
installLanHostControls(app, lanHost, process.env.SUMOER_RUNTIME_MODE === "desktop");

installRecognitionVocabularyRoutes(app, store);

const localCueClient=isLocalControlRequest;
app.get("/api/voice/cues",async(request,response)=>{response.json({available:localCueClient(request)&&await nativeCues.prepare()});});
const CueCommand=z.object({owner:z.string().regex(/^[\w-]{1,100}$/u),id:z.string().regex(/^[\w-]{1,100}$/u),kind:z.enum(["ready","end","search-quick","search-deep"]),gain:z.number().finite().min(0).max(4)});
app.post("/api/voice/cues/play",async(request,response,next)=>{
 try{if(!localCueClient(request)){response.status(403).json({error:"仅允许本机播放提示音"});return;}
  const command=CueCommand.parse(request.body);
  response.once("close",()=>{if(!response.writableEnded)nativeCues.stop(command.owner,command.id);});
  response.json(await nativeCues.play(command));
 }catch(error){next(error);}
});
app.post("/api/voice/cues/stop",(request,response,next)=>{try{if(!localCueClient(request)){response.status(403).json({error:"仅允许本机播放提示音"});return;}const command=CueCommand.pick({owner:true,id:true}).partial({id:true}).parse(request.body);nativeCues.stop(command.owner,command.id);response.json({ok:true});}catch(error){next(error);}});

app.get("/api/health", async (_request, response) => {
  await memory.ensureProbed();
  const runtime = resolveRuntimeConfig(process.env);
  response.json({
    ok: true,
    appVersion: process.env.SUMOER_APP_VERSION || "development",
    conversationRecoveryVersion: 1,
    conversationRecoveryLimits,
    instanceToken: process.env.SUMOER_INSTANCE_TOKEN,
    instance: {
      token: process.env.SUMOER_INSTANCE_TOKEN,
      pid: process.pid,
      startedAt,
      mode: process.env.SUMOER_RUNTIME_MODE || "development",
      dataIdentity,
      storeId: process.env.SUMOER_STORE_ID,
      dataRoot: process.env.SUMOER_USER_DATA_ROOT,
      turnCount: store.countTurns(),
    },
    runtime,
    memory: {
      engine: "mem0-oss",
      heldCount: memory.heldMemoryCount,
      available: memory.operational,
      configured: memory.available,
      lastError: memory.lastError,
      embedding: resolveMemoryRuntimeConfig(process.env),
      seed: memory.seedStatus(),
    },
    speech: {
      transport: "websocket",
      engine: resolveVoiceEngine(process.env),
      path: "/api/voice",
      ...resolveSpeechRuntimeConfig(process.env),
    },
  });
});

// Identity-only connection probe must not wait on a cloud embedding request.
app.get('/api/connection', (_request, response) => {
  response.json({ ok: true, appVersion: process.env.SUMOER_APP_VERSION || 'development',
    conversationRecoveryVersion:1,conversationRecoveryLimits,
    instanceToken: process.env.SUMOER_INSTANCE_TOKEN, dataIdentity,
    instance: { token: process.env.SUMOER_INSTANCE_TOKEN, pid: process.pid, startedAt,
      mode: process.env.SUMOER_RUNTIME_MODE || 'development', dataIdentity,
      storeId: process.env.SUMOER_STORE_ID, dataRoot: process.env.SUMOER_USER_DATA_ROOT,
      turnCount: store.countTurns() } });
});

app.get("/api/history", (request, response) => {
  const parsedLimit = Number(request.query.limit || 200);
  const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(500, parsedLimit)) : 200;
  const parsedBeforeId = request.query.beforeId === undefined ? undefined : Number(request.query.beforeId);
  const beforeId = parsedBeforeId !== undefined && Number.isFinite(parsedBeforeId)
    ? Math.max(1, Math.floor(parsedBeforeId))
    : undefined;
  const turns = store.listTurnsPage(limit, beforeId);
  const total = store.countTimelineTurns();
  const oldestId = turns[0]?.id;
  response.json({
    turns,
    total,
    hasMore: oldestId !== undefined && store.countTurnsBefore(oldestId) > 0,
    nextBeforeId: oldestId,
    dataIdentity,
  });
});

app.get("/api/sessions", (request, response) => {
  const limit = Math.min(500, Number(request.query.limit || 100));
  response.json({ sessions: store.listSessions(limit) });
});

app.get("/api/dreams", (request, response) => {
  const parsed = Number(request.query.limit || 100);
  const limit = Number.isFinite(parsed) ? Math.max(1, Math.min(500, parsed)) : 100;
  response.json({ dreams: store.listDreamActivity(limit) });
});

const EndSessionBody = z.object({
  reason: z.enum(["manual", "silence"]).default("manual"),
});

app.post("/api/sessions/:id/end", async (request, response, next) => {
  try {
    const body = EndSessionBody.parse(request.body);
    await dreams.endAndDream(request.params.id, body.reason);
    const session = store.getSession(request.params.id);
    response.status(202).json({
      ok: true,
      sessionId: request.params.id,
      dreamStatus: session?.dreamStatus || "pending",
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/memory-reconciliation/independent-store-import',async(request,response,next)=>{
  try {response.json(await independentImports.run(request.body));}
  catch(error){if(error instanceof IndependentStoreImportError)response.status(409).json({errorCode:error.code,message:error.message});else next(error);}
});

app.post("/api/memory-sync/operations", async (request, response) => {
  try { response.json(await memorySync.apply(request.body)); }
  catch (error) {
    if (error instanceof MemorySyncRequestError) response.status(400).json({errorCode:error.code});
    else response.status(503).json({errorCode:'memory_sync_unavailable'});
  }
});

app.get("/api/persona", (_request, response) => {
  response.json({ content: persona.read() });
});

app.put("/api/persona", (request, response, next) => {
  try {
    const body = z.object({ content: z.string().trim().min(1).max(100_000) }).parse(request.body);
    persona.update(body.content);
    response.json({ ok: true, content: persona.read() });
  } catch (error) {
    next(error);
  }
});

const PersonaCardsBody = z.object({
  preamble: z.string().trim().min(1),
  cards: z.array(z.object({
    id: z.string().min(1),
    title: z.string().trim().min(1),
    body: z.string().trim().min(1),
  })).min(1).max(100),
});

app.get("/api/persona/cards", (_request, response, next) => {
  try {
    response.json(parsePersonaCards(persona.read()));
  } catch (error) {
    next(error);
  }
});

app.put("/api/persona/cards", (request, response, next) => {
  try {
    const document = PersonaCardsBody.parse(request.body);
    persona.update(serializePersonaCards(document));
    response.json(parsePersonaCards(persona.read()));
  } catch (error) {
    next(error);
  }
});

app.get('/api/memory-backup/revision', async (_request, response, next) => {
  response.setHeader('Cache-Control', 'no-store');
  try { response.json(await memoryBackups.revision()); } catch (error) { next(error); }
});
app.get('/api/memory-backup/snapshot', async (request, response) => {
  const signal = requestAbortSignal(request, response);
  let snapshot: Awaited<ReturnType<MemorySnapshotService['create']>> | undefined;
  response.setHeader('Cache-Control', 'no-store');
  try {
    snapshot = await memoryBackups.create(signal);
    response.setHeader('Content-Type', 'application/octet-stream');
    response.setHeader('Content-Disposition', 'attachment; filename="sumoer-memory-snapshot.gz"');
    await pipeline(createReadStream(snapshot.path), response, { signal });
  } catch (error) {
    if (signal.aborted || response.headersSent) { if (!response.destroyed) response.destroy(); }
    else if (error instanceof MemorySnapshotBusyError) response.status(503).json({error:'memory_snapshot_busy'});
    else response.status(500).json({error:'memory_snapshot_failed'});
  } finally { await snapshot?.dispose(); }
});

app.get('/api/growth/stories', (request,response,next) => {
  try {
    const args=z.object({kind:z.enum(['memory','growth']).optional(),before:z.coerce.number().int().positive().optional(),limit:z.coerce.number().int().min(1).max(40).optional()}).parse(request.query);
    response.setHeader('Cache-Control','private, no-store');
    response.json(store.growthStories(args.kind,args.before,args.limit));
  } catch(error){next(error);}
});

app.get('/api/growth/activity', (request,response,next) => {
  try {
    const args=z.object({kind:z.enum(['memory','growth']).default('growth'),before:z.coerce.number().int().positive().optional(),limit:z.coerce.number().int().min(1).max(40).optional()}).parse(request.query);
    response.setHeader('Cache-Control','private, no-store');
    response.json(store.growthActivity(args.kind,args.before,args.limit));
  } catch(error){next(error);}
});

app.get('/api/growth/standing', (_request, response) => {
  const view = growth.projection();
  response.setHeader('Cache-Control', 'no-store');
  response.json({name:'助手的成长', stage:view.stage, fingerprint:view.fingerprint,
    judgments:view.judgments, stances:view.stances});
});

app.get("/api/memories", async (request, response, next) => {
  try {
    const options = z.object({ sort: z.enum(["importance", "created", "updated"]).optional(), order: z.enum(["asc", "desc"]).optional() }).parse(request.query);
    response.json({ memories: memoryListResponse(await memory.list(options)), available: memory.available });
  } catch (error) {
    next(error);
  }
});

// Authenticated maintenance uses the running instance's writer queue, never an offline competing writer.
installMemoryHistoryRecheckRoutes(app,new MemoryHistoryRecheck(store,memory,()=>lanSessions.count()>0||(voiceServer?.clients.size??0)>0||(lanVoice?.clients.size??0)>0,usageLedger));
app.post('/api/memory-reconciliation/source-archive',async(request,response,next)=>{try{
 const input=z.array(z.object({sourceId:z.string().min(1).max(200),origin:z.literal('desktop-original'),original:z.object({id:z.union([z.number(),z.string()]).optional(),sessionId:z.string(),role:z.enum(['user','assistant']),content:z.string().max(20000),createdAt:z.string().optional(),sourceVersion:z.number().int().positive().optional(),playback:z.object({interrupted:z.boolean(),incomplete:z.boolean(),spokenPrefix:z.string().max(20000),modelTextOffset:z.number().int().nonnegative().optional()}).strict().optional()}).strict()}).strict()).max(200).parse(request.body);
 response.json(await memory.importSourceArchive(input));}catch(error){next(error);}});
app.post('/api/memory-reconciliation/source-plans',async(request,response,next)=>{try{const input=z.object({ids:z.array(z.string().min(1).max(160)).max(12),sessionIds:z.array(z.string().min(1).max(160)).max(8),proposal:z.unknown().optional(),turnIds:z.array(z.number().int().positive()).max(400).optional(),sourceIds:z.array(z.string().min(1).max(200)).max(200).optional(),confirmations:z.array(z.object({sourceId:z.string().min(1).max(200),question:z.string().min(1).max(4000),answer:z.string().min(1).max(2000)}).strict()).max(4).optional()}).strict().parse(request.body);response.json(await memory.planSourceRepair(input));}catch(error){next(error);}});
app.post('/api/memory-reconciliation/source-plans/:id/apply',async(request,response,next)=>{try{response.json(await memory.applySourceRepair(request.params.id));}catch(error){next(error);}});
app.get('/api/memory-reconciliation/source-questions',(_request,response)=>response.json({questions:memory.sourceRepairQuestions()}));
app.get('/api/memory-consolidation',(_request,response,next)=>{try{response.json(memory.memoryConsolidationStatus());}catch(error){next(error);}});
app.post('/api/memory-consolidation/run',(_request,response)=>{dreams.requestConsolidation();response.status(202).json({queued:true});});
app.post('/api/memory-consolidation/:id/undo',async(request,response,next)=>{try{response.json(await memory.undoMemoryConsolidation(request.params.id));}catch(error){next(error);}});

function ownerPromptAction(response:express.Response,action:()=>unknown){
  try{response.json(action());}catch(error){const code=error instanceof z.ZodError?'owner_prompt_request_invalid':error instanceof Error?error.message:'owner_prompt_state_unavailable';response.status(code.endsWith('unauthorized')?403:code.endsWith('revision_conflict')||code.endsWith('owner_already_configured')?409:code.endsWith('state_invalid')||code.endsWith('state_unavailable')?503:400).json({error:code});}
}
app.get('/api/owner-prompt',(_request,response)=>ownerPromptAction(response,()=>ownerPrompt.read()));
// Explicit user settings actions use the existing paired-app access policy.
// Chat tools and automatic reconciliation never call these routes.
app.put('/api/owner-prompt/manual',(request,response)=>ownerPromptAction(response,()=>{
  const input=z.object({text:z.string().min(1).max(32768),expectedRevision:z.string().length(64),manualConfirmed:z.literal(true)}).strict().parse(request.body);
  return ownerPrompt.updateManual(input);
}));
app.post('/api/owner-prompt/manual-lock',(request,response)=>ownerPromptAction(response,()=>{
  const input=z.object({expectedRevision:z.string().length(64),manualConfirmed:z.literal(true)}).strict().parse(request.body);
  return ownerPrompt.lockManual(input);
}));
app.post('/api/owner-prompt/owner',(request,response)=>ownerPromptAction(response,()=>ownerPrompt.configureOwner(z.string().min(32).max(4096).parse(request.body?.ownerKey))));
app.put('/api/owner-prompt',(request,response)=>ownerPromptAction(response,()=>{
  const input=z.object({text:z.string().min(1).max(32768),expectedRevision:z.string().length(64)}).strict().parse(request.body);
  return ownerPrompt.update({...input,ownerKey:request.get('X-Sumoer-Owner-Key')});
}));
app.post('/api/owner-prompt/lock',(request,response)=>ownerPromptAction(response,()=>{
  const input=z.object({expectedRevision:z.string().length(64)}).strict().parse(request.body);
  return ownerPrompt.lock({...input,ownerKey:request.get('X-Sumoer-Owner-Key')||''});
}));

app.get("/api/memory-reconciliation/logs", (request, response, next) => {
  try {
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(100),
      beforeId: z.coerce.number().int().positive().optional(),
      sessionId: z.string().trim().min(1).max(200).optional(),
    }).parse(request.query);
    response.json(store.listMemoryReconciliationLogs(query.limit, query.beforeId, query.sessionId));
  } catch (error) {
    next(error);
  }
});

app.post("/api/memories/import-seed", async (_request, response, next) => {
  try {
    response.json(await memory.importSeed());
  } catch (error) {
    next(error);
  }
});

app.post("/api/memories/import", async (request, response, next) => {
  try {
    const body = z.object({ text: z.string().trim().min(4).max(10_000) }).parse(request.body);
    response.json(await memory.importNaturalLanguage(body.text));
  } catch (error) {
    next(error);
  }
});

app.get("/api/memories/:id/history", async (request, response, next) => {
  try {
    response.json({ revisions: await memory.history(request.params.id) });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/memories/:id", async (request, response, next) => {
  try {
    const body = z.object({
      title: z.string().trim().min(1).max(48),
      content: z.string().trim().min(4).max(2_000),
      kind: z.enum(["fact", "preference", "interaction", "rule"]).optional(),
    }).parse(request.body);
    await memory.updateCard(request.params.id, body);
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/memories/:id", async (request, response, next) => {
  try {
    await memory.delete(request.params.id);
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

const ContextBody = z.object({
  query: z.string().trim().min(1),
  sleepMode: z.boolean().default(false),
});

app.post("/api/context", async (request, response, next) => {
  try {
    const body = ContextBody.parse(request.body);
    const recall = await memory.recall(body.query);
    const memories = [...recall.facts, ...recall.preferences];
    response.json({
      memories,
      system: buildSystemContext({ persona: persona.read(),ownerPrompt:ownerPrompt.read().text, standing: memory.getStandingContext(), ...recall, sleepMode: body.sleepMode }),
    });
  } catch (error) {
    next(error);
  }
});

const TurnBody = z.object({
  sessionId: z.string().default(() => randomUUID()),
  user: z.string().trim().min(1),
  assistant: z.string().trim().min(1),
});

app.post("/api/turns", async (request, response, next) => {
  try {
    const body = TurnBody.parse(request.body);
    store.appendTurn(body.sessionId, "user", body.user);
    store.appendTurn(body.sessionId, "assistant", body.assistant);
    response.json({ ok: true, sessionId: body.sessionId });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/release-sentinel/:sessionId", (request, response) => {
  const expected = process.env.SUMOER_RELEASE_SENTINEL;
  if (!expected || request.params.sessionId !== expected) {
    response.status(404).json({ error: "不存在" });
    return;
  }
  store.deleteSession(request.params.sessionId);
  response.json({ ok: true });
});



const chatTurnDependencies: ChatTurnDependencies = {
  prepareMemoryTurn: turn => {
    // Typed corrections must be durable sources before they can teach a spelling.
    store.appendTurn(turn.sessionId,'user',turn.text,undefined,undefined,turn.responseId);
    return memory.prepareMemoryTurn({sessionId:turn.sessionId,responseId:turn.responseId,userText:turn.text,turns:store.listSessionTurns(turn.sessionId)});
  },
  queryMemory: (query, topK, signal, context) => memory.queryMemory(query, topK, signal, context),
  recall: (query) => memory.recall(query),
  buildSystem: (recall, sleepMode) => buildSystemContext({
    memoryQueryMode: "on-demand",
    persona: persona.read(),
    ownerPrompt:ownerPrompt.read().text,
    standing: memory.getStandingContext(),
    ...recall,
    sleepMode,
  }),
  listHistory: (id, rounds) => conversationHistory(store.listRollingContextTurns(id, rounds)),
  listSearchHistory: (id) => conversationHistory(store.listSessionTurns(id)),
  openStream: (chatInput) => openChatStream({ ...chatInput, env: process.env }),
  appendTurn: (id, role, content, segments, operationId) => store.appendTurn(id, role, content, segments, undefined, operationId),
  completedTurn: (id, hash) => store.completedChatTurn(id, hash),
  commitTurn: (id, hash, user, result) => store.commitChatTurn(id, hash, user, result),
  observeTurn: (user, assistant, turn) => {runGrowth();void memory.ensureTurnMemory({sessionId:turn.sessionId,responseId:turn.responseId,userText:user,assistantText:assistant,turns:store.listContextTurns(turn.sessionId,turn.contextRounds)}).catch(()=>undefined);},
  confirmMemoryAcknowledgement:turn=>memory.ensureTurnMemory({sessionId:turn.sessionId,responseId:turn.responseId,userText:turn.text,turns:[...store.listContextTurns(turn.sessionId,turn.contextRounds),{role:"user",content:turn.text}]}),
  assessMemoryAcknowledgement:reply=>assessMemoryAcknowledgement(reply,process.env),
  queueExplicitMemory: (responseId, id, text) => explicitMemories.enqueue(responseId, id, text),
  saveLatency: (latency) => store.saveTurnLatency(latency),
};

const activeChatRequests = new Set<string>();
const recoverableChat = new RecoverableChat(store,chatTurnDependencies,id=>dreams.holdSession(id));
void recoverableChat.resume();
app.post('/api/chat/cancel',(request,response,next)=>{
  try {
    const body=z.object({requestId:z.string().uuid(),sessionId:z.string().min(1)}).parse(request.body);
    recoverableChat.cancel(body.requestId,body.sessionId);response.json({ok:true});
  } catch(error){next(error);}
});
function holdChatRequest(id: string): () => void {
  if (activeChatRequests.has(id)) throw new Error("这条请求正在处理，请等待完成后重试");
  activeChatRequests.add(id);
  return () => { activeChatRequests.delete(id); };
}

app.post("/api/chat", async (request, response, next) => {
  let releaseDreamHold: (() => void) | undefined;
  let releaseRequest: (() => void) | undefined;
  try {
    const body = ChatBody.parse(request.body);
    const responseId = body.requestId || randomUUID();
    const sessionId = body.sessionId || responseId;
    releaseRequest = holdChatRequest(responseId);
    releaseDreamHold = dreams.holdSession(sessionId);
    const result = await runChatTurn({
      ...body, sessionId, responseId, signal: requestAbortSignal(request, response),
    }, {
      ...chatTurnDependencies,
      openStream: (input) => completeChatAsStream({ ...input, env: process.env }),
    });
    if (!result) throw new Error("请求被上游安全策略拒绝");
    response.json(result);
  } catch (error) {
    next(error);
  } finally {
    releaseDreamHold?.();
    releaseRequest?.();
  }
});

app.post("/api/chat/stream", async (request, response) => {
  let releaseDreamHold: (() => void) | undefined;
  let releaseRequest: (() => void) | undefined;
  const sendEvent = (event: unknown) => {
    if (!response.writableEnded) response.write(`${JSON.stringify(event)}\n`);
  };
  try {
    const body = ChatBody.parse(request.body);
    const responseId = body.requestId || randomUUID();
    const sessionId = body.sessionId || responseId;
    if(body.recoverable){
      if(!body.requestId||!body.sessionId)throw Error('可恢复请求必须有固定的请求和会话标识');
      response.status(200).set({'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-cache, no-transform','X-Accel-Buffering':'no'});response.flushHeaders();
      await recoverableChat.subscribe({sessionId,responseId,text:body.text,provider:body.provider,sleepMode:body.sleepMode,contextRounds:body.contextRounds},sendEvent,requestAbortSignal(request,response),body.afterEventId);
      return;
    }
    releaseRequest = holdChatRequest(responseId);
    releaseDreamHold = dreams.holdSession(sessionId);
    response.status(200);
    response.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    response.setHeader("Cache-Control", "no-cache, no-transform");
    response.setHeader("X-Accel-Buffering", "no");
    response.flushHeaders();
    const signal = requestAbortSignal(request, response);
    await runChatTurn({
      sessionId,
      responseId,
      text: body.text,
      provider: body.provider,
      sleepMode: body.sleepMode,
      contextRounds: body.contextRounds,
      signal,
    }, chatTurnDependencies, sendEvent);
  } catch (error) {
    const message = error instanceof Error ? error.message : "未知错误";
    if (!response.headersSent) response.status(error instanceof z.ZodError ? 400 : 500);
    sendEvent({ type: "error", message });
  } finally {
    releaseDreamHold?.();
    releaseRequest?.();
    if (!response.writableEnded) response.end();
  }
});

app.get('/api/diagnostics/calls', (_request,response) => {
  response.json({entries:readCallDiagnostics(store)});
});

app.get("/api/diagnostics/latency", (request, response, next) => {
  try {
    const limit = z.coerce.number().int().min(1).max(500).default(100).parse(request.query.limit);
    response.json({ entries: store.listTurnLatencies(limit) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/diagnostics/voice-segments", (request, response, next) => {
  try {
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(500).default(100),
      responseId: z.string().trim().min(1).optional(),
    }).parse(request.query);
    response.json({ entries: store.listTtsSegmentLogs(query.limit, query.responseId).map(entry => ({
      ...entry, responseKey: callDiagnosticResponseKey(entry.responseId),
    })) });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/diagnostics/latency/:responseId", (request, response, next) => {
  try {
    const body = z.object({
      firstTextRenderedMs: z.number().int().nonnegative().optional(),
      firstPlaybackMs: z.number().int().nonnegative().optional(),
    }).refine((value) => value.firstTextRenderedMs !== undefined || value.firstPlaybackMs !== undefined)
      .parse(request.body);
    store.updateTurnLatencyClient(request.params.responseId, body);
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

const webDist = join(root, "dist");
if (existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get(spaFallbackPath(), (_request, response) =>
    response.sendFile(join(webDist, "index.html")),
  );
}

app.use(
  (
    error: unknown,
    _request: express.Request,
    response: express.Response,
    _next: express.NextFunction,
  ) => {
    const message = error instanceof Error ? error.message : "未知错误";
    response.status(error instanceof z.ZodError ? 400 : error instanceof MemoryRuleRejectionError ? 422 : 500)
      .json({ error: message, ...(error instanceof MemoryRuleRejectionError ? { code: error.code } : {}) });
  },
);

const server = createServer(app);
server.once("close",()=>nativeCues.close());
process.once("exit",()=>nativeCues.close());
const standalone = process.env.SUMOER_RUNTIME_MODE === 'server';
const voiceServer = attachVoiceServer({ ...voiceDependencies, server, authorize: access.authorized,
  ...(standalone ? {onSession:(id: string,socket: import('ws').WebSocket) => lanSessions.session(id,socket)} : {}),
});
if (standalone) voiceServer.on('connection',socket => trackVoiceSocket(socket,lanSessions,ids=>{
  recordCallDiagnostics(store,(ids.length?ids:[undefined]).map(call=>({event:'heartbeat_timeout',timestamp:Date.now(),call,code:'missing_pong'})));
}));
server.once("close", () => { dreams.dispose();growth.dispose();usageBalances?.close();lanSessions.close(); void lanHost.close(); });
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => {
  dreams.dispose();growth.dispose();
  usageBalances?.close();
  for (const socket of voiceServer.clients) socket.terminate();
  voiceServer.close();
  const deadline = setTimeout(() => process.exit(0), 1500); deadline.unref();
  void lanHost.close().finally(() => server.close(() => process.exit(0)));
});
export const backendListening = new Promise<import('node:net').AddressInfo>((resolve, reject) => {
  server.once('error', reject);
  const preparationStarted = performance.now();
  void prepareVoiceEngine(resolveVoiceEngine(process.env)).then(() => {
  console.log(`语音引擎准备完成：${Math.round(performance.now() - preparationStarted)} ms（连接前准备，不计入说完后的语音延迟）`);
  server.listen(port, serverRuntime.host, () => {
  const address = server.address();
  if (!address || typeof address === 'string') { reject(new Error('Listener has no network address')); return; }
  access.bindPort(address.port);
  server.removeListener('error', reject);
  resolve(address);
  console.log(`语音陪伴助手核心服务：http://127.0.0.1:${address.port}`);
  if (process.env.SUMOER_RUNTIME_MODE === "development") {
    console.log(`开发页面配对链接：http://127.0.0.1:5173/#access=${encodeURIComponent(accessToken)}`);
  }
  });
  }).catch(error => {
    console.error('语音引擎准备失败，服务未开始监听');
    reject(error);
  });
});
