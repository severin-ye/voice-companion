import { z } from 'zod';
import type { ConversationStore } from './store.js';
import { assistantSegmentsToSpokenText, sanitizeLegacyAssistantHistory } from '../shared/assistant-content.js';
import type { Express } from 'express';

export const RECOGNITION_VOCABULARY_KEY = 'memory.recognition-vocabulary.v1';
export type AsrHints = {
  hotwords?: string[];
  // Semantic provenance only: these fields must never enter provider corpus JSON.
  confirmedWords?: string[];
  topicSources?: Array<{word:string;turnId:number;sessionId:string}>;
  contextData?: Array<{ speaker: 'user' | 'bot'; text: string }>;
};
type VocabularyStore = Pick<ConversationStore, 'getState' | 'setState'>;
const boundedText = (min: number, max: number) => z.string().refine(value =>
  value === value.trim() && Array.from(value).length >= min && Array.from(value).length <= max
  && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value));
const provenanceText = (max: number) => z.string().refine(value => value.trim().length > 0 && Array.from(value).length <= max);
const ConfirmedTerm = z.object({
  word: boundedText(2, 24), sourceId: provenanceText(200), confirmation: provenanceText(2000),
}).strict();
const StoredTerm = ConfirmedTerm.extend({ timestamp: z.iso.datetime() }).strict();
export type RecognitionTerm = z.infer<typeof StoredTerm>;
const StoredVocabulary = z.object({ terms: z.array(StoredTerm).max(2048) }).strict();
const VocabularyInput = z.object({terms: z.array(ConfirmedTerm).min(1).max(32)}).strict();

export class RecognitionVocabularyError extends Error {
  constructor(public readonly status: 400 | 409, message: string) { super(message); }
}

export function readRecognitionVocabulary(store: Pick<VocabularyStore, 'getState'>): RecognitionTerm[] {
  const raw = store.getState(RECOGNITION_VOCABULARY_KEY);
  if (raw === undefined) return [];
  try { return StoredVocabulary.parse(JSON.parse(raw)).terms; }
  catch { throw new RecognitionVocabularyError(409, '识别词表状态异常，请先检查已保存的数据'); }
}

// Caller supplies the actual human confirmation and its source; model guesses
// and dialogue context never enter this persistent list automatically.
export function mergeRecognitionVocabulary(store: VocabularyStore, body: unknown): RecognitionTerm[] {
  const parsed = VocabularyInput.safeParse(body);
  if (!parsed.success) throw new RecognitionVocabularyError(400, '识别词表需要有效词语、确认来源和用户确认正文（最多32条）');
  const previous = readRecognitionVocabulary(store);
  const terms = [...previous];
  for (const term of parsed.data.terms) {
    if (!terms.some(old => old.word === term.word && old.sourceId === term.sourceId && old.confirmation === term.confirmation)) {
      terms.push({...term, timestamp: new Date().toISOString()});
    }
  }
  if (terms.length > 2048) throw new RecognitionVocabularyError(400, '识别词表最多保存2048条确认记录，原有记录保留');
  if (terms.length !== previous.length) store.setState(RECOGNITION_VOCABULARY_KEY, JSON.stringify({terms}));
  return terms;
}

// The application installs these routes after its shared access middleware.
export function installRecognitionVocabularyRoutes(app: Express, store: VocabularyStore): void {
  app.get('/api/speech-recognition/terms', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    try { response.json({terms: readRecognitionVocabulary(store)}); }
    catch (error) { if (error instanceof RecognitionVocabularyError) response.status(error.status).json({error:error.message}); else next(error); }
  });
  app.post('/api/speech-recognition/terms', (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    try { response.json({terms: mergeRecognitionVocabulary(store, request.body)}); }
    catch (error) { if (error instanceof RecognitionVocabularyError) response.status(error.status).json({error:error.message}); else next(error); }
  });
}

type AsrCorrectionSource = {content: string; id?: number | string; sessionId?: string};
type AsrCorrectionTurn = AsrCorrectionSource & {role: string};

/** Bind a standalone correction to its prior user source without guessing a replacement sentence. */
export function bindExplicitAsrCorrection(currentUser: AsrCorrectionSource, history: readonly AsrCorrectionTurn[]):
  {word: string; correction: AsrCorrectionSource; original: AsrCorrectionSource} | undefined {
  const word = currentUser.content.trim().match(/^(?:我说(?:的)?是|我说(?!的?不是)|(?:我说的)?不是[^，。！？!?；;\r\n]{1,24}[，,]\s*(?:而)?是)\s*([^，。！？!?；;“”"\r\n]{2,24})(?:[，,]\s*不是[^，。！？!?；;\r\n]{1,24})?[。.]?$/u)?.[1].trim();
  if (!word || /^(?:不|没|别|并非)/u.test(word) || /[吗呢么]$/u.test(word) || !boundedText(2,24).safeParse(word).success) return;
  const currentIndex = currentUser.id === undefined ? -1 : history.findIndex(turn => turn.role === 'user' && turn.id === currentUser.id);
  const original = [...(currentIndex < 0 ? history : history.slice(0,currentIndex))].reverse().find(turn => turn.role === 'user');
  if (!original || currentUser.sessionId !== undefined && original.sessionId !== undefined && currentUser.sessionId !== original.sessionId) return;
  const source = ({content,id,sessionId}: AsrCorrectionSource): AsrCorrectionSource => ({content,...(id === undefined ? {} : {id}),...(sessionId === undefined ? {} : {sessionId})});
  return {word, correction:source(currentUser), original:source(original)};
}

export function buildSessionAsrHints(
  store: Pick<ConversationStore, 'getState' | 'listSessionTurns'>, sessionId: string,
): AsrHints {
  let terms: RecognitionTerm[];
  try { terms = readRecognitionVocabulary(store); } catch { return {}; }
  const turns = store.listSessionTurns(sessionId).filter(turn => turn.sessionId === sessionId).slice(-20).reverse()
    .filter(turn=>turn.role!=='user'||turn.recognition?.status!=='pending');
  const heard=turns.map(turn=>({turn,content:turn.role === 'user' ? turn.content
    : turn.playback && (turn.playback.interrupted || turn.playback.incomplete) ? turn.playback.spokenPrefix
    : turn.segments?.length ? assistantSegmentsToSpokenText(turn.segments) : sanitizeLegacyAssistantHistory(turn.content)}));
  // Keep the latest user source even when the bot's following reply fills the context budget.
  const latestUser = heard.find(entry => entry.turn.role === 'user');
  let reservedUser = Math.min(240, Array.from(latestUser?.content || '').length);
  let remaining = 240;
  const contextData: NonNullable<AsrHints['contextData']> = [];
  for (const {turn,content} of heard) {
    // Recognition context reflects audible conversation, never stage directions
    // or a generated suffix that playback receipts say was not heard.
    if (turn === latestUser?.turn) reservedUser = 0;
    const text = Array.from(content).slice(0, remaining - reservedUser).join('');
    if (text) { contextData.push({speaker: turn.role === 'user' ? 'user' : 'bot',text}); remaining -= Array.from(text).length; }
    if (!remaining) break;
  }
  const ranked:Array<{word:string;score:number;order:number;source?:NonNullable<AsrHints['topicSources']>[number]}>=[];
  // Only a current-session request hint; this does not confirm spelling or add a persistent alias.
  const correction = latestUser && bindExplicitAsrCorrection(latestUser.turn, heard.slice(heard.indexOf(latestUser)+1).map(entry=>entry.turn).reverse());
  if(correction && Number.isSafeInteger(latestUser?.turn.id))
    ranked.push({word:correction.word,score:2000,order:0,source:{word:correction.word,turnId:latestUser!.turn.id,sessionId}});
  terms.forEach((term,index)=>{
    const topic=heard.findIndex(entry=>entry.content.includes(term.word));
    const personal=/(?:昵称|称呼|名字|叫我|叫你|我的名字|你的名字)/u.test(term.confirmation);
    ranked.push({word:term.word,score:topic>=0?1000/(topic+1)+200:personal?150:0,order:index});
  });
  heard.forEach(({turn,content},index)=>{
    if(turn.role!=='user'||!Number.isSafeInteger(turn.id))return;
    const words:string[]=[];
    for(const pattern of [/[《〈「『“"]([^》〉」』”"\r\n]{2,24})[》〉」』”"]/gu,/(?:名字(?:是|叫)|名叫|叫做|称为|昵称(?:是|叫)|项目叫|改名为|以后叫|我叫)([^，。！？!?；;\r\n]{2,24})/gu]){
      for(const match of content.matchAll(pattern))words.push(match[1]);
    }
    for(const match of content.matchAll(/\b[A-Za-z][A-Za-z0-9_.+-]{2,23}\b/gu))words.push(match[0]);
    for(const word of new Set(words))if(boundedText(2,24).safeParse(word).success)ranked.push({word,score:100/(index+1),order:0,source:{word,turnId:turn.id,sessionId}});
  });
  ranked.sort((a,b)=>b.score-a.score||b.order-a.order);
  const selected=new Map<string,typeof ranked[number]>();let wordBudget=40;
  for(const candidate of ranked){const size=Array.from(candidate.word).length;if(selected.has(candidate.word)||size>wordBudget)continue;selected.set(candidate.word,candidate);wordBudget-=size;}
  const confirmedWords=[...new Set(terms.map(term=>term.word))];
  const topicSources=[...selected.values()].flatMap(candidate=>candidate.source?[candidate.source]:[]);
  return {hotwords:[...selected.keys()],contextData,...(confirmedWords.length?{confirmedWords}:{}),...(topicSources.length?{topicSources}:{})};
}

// Unicode code points, never half a surrogate pair. These deliberately small
// budgets fit well below nonstream's context budget; double-stream gets words only.
export function serializeAsrContext(hints: AsrHints, url?: string): string | undefined {
  const hotwords: Array<{word: string}> = [];
  let remainingWords = 40;
  for (const word of [...new Set(hints.hotwords || [])]) {
    const size = Array.from(word).length;
    if (!boundedText(2, 24).safeParse(word).success || size > remainingWords) continue;
    hotwords.push({word}); remainingWords -= size;
  }
  let bidirectional = false;
  try { bidirectional = /\/sauc\/bigmodel\/?$/.test(new URL(url || 'wss://default/api/v3/sauc/bigmodel_nostream').pathname); } catch { /* no additional mode inferred */ }
  let remaining = 240;
  const contextData: NonNullable<AsrHints['contextData']> = [];
  if (!bidirectional) for (const entry of (hints.contextData || []).slice(0, 20)) {
    if (entry.speaker !== 'user' && entry.speaker !== 'bot') continue;
    const text = Array.from(entry.text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()).slice(0, remaining).join('');
    if (text) { contextData.push({speaker:entry.speaker,text}); remaining -= Array.from(text).length; }
    if (!remaining) break;
  }
  if (!hotwords.length && !contextData.length) return undefined;
  return JSON.stringify({...(hotwords.length ? {hotwords} : {}), ...(contextData.length ? {context_type:'dialog_ctx',context_data:contextData} : {})});
}
