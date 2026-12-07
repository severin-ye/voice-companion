import { guardMemoryAcknowledgements } from "../../shared/memory-ack.js";
import type { MemoryWriteReceipt } from "../../shared/memory-write.js";
import { AssistantContentStream, assistantSegmentsToDisplayText, coalesceAssistantSegments, type AssistantSegment } from "../../shared/assistant-content.js";
import { filterRiskyTail } from "../../shared/risk-output-filter.js";
import { MarkdownSpeechStream, type SpeechProjection } from "../../shared/markdown-speech.js";
type StreamVoiceReplyInput = {
  deltas: AsyncIterable<string>;
  currentUserText?: string;
  confirmMemoryAcknowledgement?: () => Promise<MemoryWriteReceipt>;
  assessMemoryAcknowledgement?: (reply:string)=>Promise<boolean>;
  assessOptionalQuestion?: (question: string) => Promise<boolean>;
  memoryFeedback?: string;
  memoryFeedbackOnly?: boolean;
  resolveMemoryFeedback?:()=>Promise<string|undefined>;
  synthesize: (
    text: string,
    signal?: AbortSignal,
    voiceContext?: string,
  ) => Buffer | AsyncIterable<Buffer> | Promise<Buffer | AsyncIterable<Buffer>>;
  onAudio: (chunk: {
    text: string;
    audio: Buffer;
    sequence: number;
    chunkSequence: number;
    sourceOffsets: number[];
    readyAtMs: number;
    synthesisWaitMs: number;
  }) => void | Promise<void>;
  onTextDelta?: (delta: string, text: string, segments: AssistantSegment[]) => void | Promise<void>;
  onTextComplete?: (text: string, segments: AssistantSegment[]) => void | Promise<void>;
  onFirstDelta?: () => void;
  onSegmentEvent?: (event: {
    sequence: number;
    event: "tts_started" | "first_audio" | "last_audio" | "sent" | "complete" | "failed";
    text?: string;
    audioBytes?: number;
    error?: string;
  }) => void | Promise<void>;
  signal?: AbortSignal;
};

/** Remove an empty apology or swap two clear definition sentences before projections exist. */
async function* answerOpening(
  deltas: AsyncIterable<string>, user: string | undefined, signal: AbortSignal | undefined,
  rejected: () => boolean,
): AsyncGenerator<string> {
  const verbatim = /引用|朗读|翻译|逐字|原样|照读|原文|quote|translate|verbatim/iu.test(user ?? '');
  const correction = /(?:我说的是|我问的是|不是.{1,48}[，,；;].{0,12}(?:是|而是)|你(?:答|听|理解|搞)错)/u.test(user ?? '');
  const definition = /解释|定义|含义|什么意思|什么是|是什么|指什么/u.test(user ?? '')
    && !/(?:有没有|是否有|有无|存在).{0,16}(?:固定|统一|标准).{0,6}(?:术语|名称|叫法)/u.test(user ?? '');
  if (verbatim || (!correction && !definition)) { yield* deltas; return; }
  let pending = '';
  let removed = '';
  let preface = '';
  let decided = false;
  // Short term quotes, emphasis and parentheses are safe only when balanced at
  // a sentence boundary. A quoted sentence, cue tag or code remains untouched.
  const sentenceBoundary = (text: string): { end: number; unsafe: boolean } => {
    const stack: Array<{ close: string; start: number }> = [];
    const pairs: Record<string, string> = { '“': '”', '‘': '’', '「': '」', '『': '』', '（': '）', '(': ')' };
    let boldAt = -1;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (/[<>\[\]{}【】`_#]/u.test(char)) return { end: -1, unsafe: true };
      if (char === '*') {
        if (text[index + 1] === '*') { boldAt = boldAt < 0 ? index : -1; index++; continue; }
        if (index === text.length - 1) return { end: -1, unsafe: false };
        return { end: -1, unsafe: true };
      }
      const top = stack.at(-1);
      if (top && index - top.start > 64) return { end: -1, unsafe: true };
      if (boldAt >= 0 && index - boldAt > 96) return { end: -1, unsafe: true };
      if (top?.close === char) { stack.pop(); continue; }
      if (char === '"' || char === "'") { stack.push({ close: char, start: index }); continue; }
      if (pairs[char]) { stack.push({ close: pairs[char], start: index }); continue; }
      if (/[”’」』）)]/u.test(char)) return { end: -1, unsafe: true };
      if (/[。！？!?；;\n]/u.test(char)) {
        return { end: index, unsafe: stack.length > 0 || boldAt >= 0 };
      }
    }
    return { end: -1, unsafe: false };
  };
  const secondSentence = (): string | undefined => {
    const { end, unsafe } = sentenceBoundary(pending);
    if (unsafe || preface.length + pending.length > 512) return preface + pending;
    if (end < 0) return undefined;
    const second = pending.slice(0, end + 1);
    // A concrete definition needs a definitional predicate or a bounded from/to relation.
    // Unknown/read-failure and negative-only sentences are never promoted to an answer.
    const defines = !/不知道|不清楚|无法|不能|未能|没(?:有)?(?:读|查|找到)|没有资料|尚未|并非|并不|不是|不(?:要|能|会|代表|等于|指)|[？?]|(?:吗|么|呢)[。！!]?\s*$/u.test(second)
      && !/^\s*(?:用户[，,]\s*)?(?:请|麻烦|劳烦|能否|可以|帮|指一下)/u.test(second)
      && (/(?:的是|定义|含义|意思).{0,160}(?:从|自).{1,120}(?:到|至).{1,100}/u.test(second)
        || /(?:指的是|是指(?!着|向|给|出)|定义为|含义是|意思是).{2,160}/u.test(second));
    return defines ? second + preface + pending.slice(end + 1) : preface + pending;
  };
  for await (const delta of deltas) {
    signal?.throwIfAborted();
    if (decided) { yield delta; continue; }
    pending += delta;
    if (preface) {
      const output = secondSentence();
      if (output !== undefined) { decided = true; yield output; pending = ''; }
      continue;
    }
    if (removed) {
      if (/[<>]/u.test(pending)) {
        decided = true; yield removed + pending; pending = '';
      }
      else if (/[\p{L}\p{N}]/u.test(pending)) { decided = true; yield pending; pending = ''; }
      else if (pending.length > 256) { decided = true; yield removed + pending; pending = ''; }
      continue;
    }
    const { end, unsafe } = sentenceBoundary(pending);
    if (unsafe) {
      decided = true; yield pending; pending = ''; continue;
    }
    if (end < 0 || end >= 256) {
      if (pending.length > 256) { decided = true; yield pending; pending = ''; }
      continue;
    }
    const first = pending.slice(0, end + 1);
    const plain = first.trim().replace(/[。！？!?；;\n]+$/u, '');
    const apology = /^(?:用户[，,]\s*)?(?:是)?(?:我|我)(?:答偏|答错|听错|理解错|搞错)了$/u.test(plain)
      || /^(?:用户[，,]\s*)?(?:抱歉|对不起|不好意思)$/u.test(plain);
    const naming = /(?:没有|无).{0,60}(?:统一|固定|标准)(?:的)?(?:术语|名称|叫法)/u.test(plain)
      && !/(?:指|定义为|意味着|也就是|从.{1,80}到)/u.test(plain);
    if (definition && naming) {
      preface = first;
      pending = pending.slice(end + 1);
      const output = secondSentence();
      if (output !== undefined) { decided = true; yield output; pending = ''; }
    } else if (correction && apology) {
      removed = first;
      pending = pending.slice(end + 1);
      if (/[<>]/u.test(pending)) { decided = true; yield removed + pending; pending = ''; }
      else if (/[\p{L}\p{N}]/u.test(pending)) { decided = true; yield pending; pending = ''; }
    } else { decided = true; yield pending; pending = ''; }
  }
  signal?.throwIfAborted();
  // A refused/cancelled response must never release a buffered opening.
  if (!rejected() && !decided && (removed || preface || pending)) yield removed + preface + pending;
}

/** Only an explicitly permitted, plaintext final question is withheld; statements flow first. */
async function* groundedOptionalQuestion(deltas: AsyncIterable<string>, input: StreamVoiceReplyInput,
  rejected: () => boolean, onOmitted: () => void): AsyncGenerator<string> {
  const user = (input.currentUserText ?? '').replace(/“[^”]*”|「[^」]*」|"[^"\n]*"/gu, '');
  const permission = /(?:可以|允许|想问的话|若想问|如果想问)[^。！？!?\n]{0,24}问/u.test(user)
    && !/(?:不(?:可以|允许|能|许)|不要|别|禁止)[^。！？!?\n]{0,24}问/u.test(user);
  const required = /(?:请|必须|务必|一定要|需要你|要求你|先|只)[^。！？!?\n]{0,12}(?:问|确认|澄清)|引用|朗读|翻译|逐字|原样|照读|原文|quote|translate|verbatim/iu.test(user);
  if (!permission || required || !input.assessOptionalQuestion) { yield* deltas; return; }
  let pending = '', question = '', bypass = false;
  // Balanced cue prefixes are emitted independently; complexity belongs only to
  // its own clause, so it cannot disable a later plain final question.
  const boundary = (text: string): {end: number; complex: boolean} => {
    const stack: string[] = []; let complex = false;
    const prefix = /^\s*(?:<action>|<voice>|[（(])/u.test(text);
    const pairs: Record<string,string> = {'（':'）','(':')','[':']','{':'}','【':'】','“':'”','‘':'’','「':'」','『':'』'};
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '<') {
        const close = text.indexOf('>', i); if (close < 0) return {end: -1, complex: true};
        const tag = text.slice(i, close + 1); complex = true;
        if (tag === '<action>' || tag === '<voice>') stack.push(tag.replace('<', '</'));
        else if (stack.at(-1) === tag) stack.pop();
        else return {end: -1, complex: true};
        i = close;
        if (prefix && !stack.length) return {end: i, complex: true};
        continue;
      }
      if (stack.at(-1)?.startsWith('</')) continue;
      if (stack.at(-1) === c) {
        stack.pop();
        if (prefix && !stack.length) return {end: i, complex: true};
        continue;
      }
      if (pairs[c] || c === '"' || c === '`') { stack.push(pairs[c] ?? c); complex = true; continue; }
      if (/[*_#>\]})】”’」』]/u.test(c)) complex = true;
      if (!stack.length && /[。！？!?；;\n]/u.test(c)) return {end: i, complex};
    }
    return {end: -1, complex};
  };
  for await (const delta of deltas) {
    input.signal?.throwIfAborted();
    if (bypass) { yield delta; continue; }
    pending += delta;
    if (question && pending.trim()) { yield question; question = ''; }
    while (pending) {
      const next = boundary(pending);
      if (next.end < 0) break;
      const sentence = pending.slice(0, next.end + 1); pending = pending.slice(next.end + 1);
      if (!next.complex && /[？?]$/u.test(sentence)) {
        if (pending.trim()) yield sentence;
        else question = sentence;
      } else yield sentence;
    }
    if (pending.length > 512) {
      bypass = true; yield question + pending; question = ''; pending = '';
    }
  }
  input.signal?.throwIfAborted();
  if (rejected()) return;
  if (question && !pending.trim()) {
    let accepted = false;
    try { accepted = await input.assessOptionalQuestion(question); } catch { /* Optional question is unavailable. */ }
    input.signal?.throwIfAborted();
    if (accepted) yield question + pending;
    else onOmitted();
  } else if (question || pending) yield question + pending;
}

export function takeNaturalSentences(value: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  let rest = value;
  while (rest) {
    const topLevel = topLevelPunctuation(rest);
    const punctuation = topLevel.find(({ char }) => /[。！？!?；;\n]/.test(char))?.index ?? -1;
    if (punctuation >= 0) {
      const sentence = rest.slice(0, punctuation + 1).trim();
      rest = rest.slice(punctuation + 1);
      if (sentence) sentences.push(sentence);
      continue;
    }
    const naturalComma = topLevel.find(({ char, index }) => {
      if (!/[，,、]/.test(char)) return false;
      const candidate = rest.slice(0, index + char.length).trim();
      const spokenClause = candidate.replace(/^(?:[（(][^）)]*[）)])+\s*/, "");
      return spokenClause.length >= 10;
    });
    if (naturalComma) {
      const cut = naturalComma.index + naturalComma.char.length;
      sentences.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut);
      continue;
    }
    if (rest.length < 54) break;
    if (bracketDepthAt(rest, 42) > 0) break;
    const window = rest.slice(0, 48);
    const naturalBreak = Math.max(
      window.lastIndexOf("，"),
      window.lastIndexOf(","),
      window.lastIndexOf("、"),
      window.lastIndexOf("："),
      window.lastIndexOf(":"),
    );
    const cut = naturalBreak >= 18 ? naturalBreak + 1 : 42;
    sentences.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut);
  }
  return { sentences, rest };
}

function bracketDepthAt(value: string, end: number): number {
  let depth = 0;
  for (let index = 0; index < Math.min(value.length, end); index += 1) {
    const char = value[index];
    if (char === "（" || char === "(" || char === "【" || char === "[") depth += 1;
    if (char === "）" || char === ")" || char === "】" || char === "]") {
      depth = Math.max(0, depth - 1);
    }
  }
  return depth;
}

function topLevelPunctuation(value: string): Array<{ index: number; char: string }> {
  const punctuation: Array<{ index: number; char: string }> = [];
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === "（" || char === "(" || char === "【" || char === "[") {
      depth += 1;
      continue;
    }
    if (char === "）" || char === ")" || char === "】" || char === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && /[。！？!?；;\n，,、]/.test(char)) {
      punctuation.push({ index, char });
    }
  }
  return punctuation;
}

export async function streamVoiceReply(
  input: StreamVoiceReplyInput,
): Promise<{ text: string; segments: number; contentSegments: AssistantSegment[] }> {
  const contentStream = new AssistantContentStream();
  let contentSegments: AssistantSegment[] = [];
  let displayedText = "";
  let pendingText = "";
  let pendingOffsets: number[] = [];
  let modelOffset = 0;
  let markdown = new MarkdownSpeechStream();
  let pendingVoiceContext: string | undefined;
  let currentVoiceContext: string | undefined;
  let sequence = 0;
  let audioTail = Promise.resolve();
  let receivedFirstDelta = false;
  let riskRejected = false;
  let optionalQuestionOmitted = false;
  const queueSentence = (text: string, sourceOffsets: number[], voiceContext = pendingVoiceContext) => {
    const normalized = text.trim();
    const trimStart = text.length - text.trimStart().length;
    const normalizedOffsets = sourceOffsets.slice(trimStart, trimStart + normalized.length);
    if (!/[\p{L}\p{N}]/u.test(normalized)) return;
    const currentSequence = sequence;
    sequence += 1;
    audioTail = audioTail.then(async () => {
      input.signal?.throwIfAborted();
      await input.onSegmentEvent?.({ sequence: currentSequence, event: "tts_started", text: normalized });
      try {
        input.signal?.throwIfAborted();
        let waitingSince = performance.now();
        const synthesized = await input.synthesize(normalized, input.signal, voiceContext);
        let chunkSequence = 0;
        let audioBytes = 0;
        let hasAudio = false;
        const emitAudio = async (audio: Buffer) => {
          input.signal?.throwIfAborted();
          const readyAt = performance.now();
          if (!hasAudio) {
            hasAudio = true;
            await input.onSegmentEvent?.({ sequence: currentSequence, event: "first_audio", text: normalized });
          }
          audioBytes += audio.byteLength;
          await input.onAudio({
            text: normalized,
            audio,
            sequence: currentSequence,
            chunkSequence,
            sourceOffsets: normalizedOffsets,
            readyAtMs: Math.round(readyAt),
            synthesisWaitMs: Math.round(readyAt - waitingSince),
          });
          chunkSequence += 1;
          waitingSince = performance.now();
        };
        if (Buffer.isBuffer(synthesized)) {
          await emitAudio(synthesized);
        } else {
          for await (const audio of synthesized) await emitAudio(audio);
        }
        if (hasAudio) {
          await input.onSegmentEvent?.({ sequence: currentSequence, event: "last_audio", text: normalized, audioBytes });
          await input.onSegmentEvent?.({ sequence: currentSequence, event: "sent", text: normalized, audioBytes });
        }
        await input.onSegmentEvent?.({ sequence: currentSequence, event: "complete", text: normalized, audioBytes });
      } catch (error) {
        await input.onSegmentEvent?.({
          sequence: currentSequence,
          event: "failed",
          text: normalized,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
    // Observe early TTS rejection while model text is still streaming; final await keeps the error.
    void audioTail.catch(() => undefined);
  };

  const flushPending = () => {
    queueSentence(pendingText, pendingOffsets, pendingVoiceContext);
    pendingText = "";
    pendingOffsets = [];
  };

  const appendSpokenText = ({ text, sourceOffsets }: SpeechProjection) => {
    if (!text) return;
    if (pendingText && pendingVoiceContext !== currentVoiceContext) flushPending();
    pendingVoiceContext = currentVoiceContext;
    pendingText += text;
    pendingOffsets.push(...sourceOffsets);
    const split = takeNaturalSentences(pendingText);
    let cursor = 0;
    for (const sentence of split.sentences) {
      const start = pendingText.indexOf(sentence, cursor);
      queueSentence(sentence, pendingOffsets.slice(start, start + sentence.length), pendingVoiceContext);
      cursor = start + sentence.length;
    }
    pendingOffsets = pendingOffsets.slice(pendingText.length - split.rest.length);
    pendingText = split.rest;
  };

  const projectSegments = async (incoming: AssistantSegment[]) => {
    if (!incoming.length) return;
    for (const segment of incoming) {
      if (segment.kind === "voice") {
        appendSpokenText(markdown.finish());
        markdown = new MarkdownSpeechStream(modelOffset);
        flushPending();
        currentVoiceContext = segment.text;
      } else if (segment.kind === "action") {
        appendSpokenText(markdown.finish());
        const action = `（${segment.text}）`;
        appendSpokenText({ text: action, sourceOffsets: [modelOffset + 8,
          ...Array.from({ length: segment.text.length }, (_, i) => modelOffset + 8 + i + 1),
          modelOffset + segment.text.length + 17] });
        modelOffset += segment.text.length + 17;
        markdown = new MarkdownSpeechStream(modelOffset);
      } else {
        appendSpokenText(markdown.push(segment.text));
        modelOffset += segment.text.length;
      }
    }
    contentSegments = coalesceAssistantSegments([...contentSegments, ...incoming]);
    const nextDisplayedText = assistantSegmentsToDisplayText(contentSegments);
    const displayDelta = nextDisplayedText.slice(displayedText.length);
    displayedText = nextDisplayedText;
    if (displayDelta && input.onTextDelta) await input.onTextDelta(displayDelta, displayedText, contentSegments);
  };

  const guardedDeltas = guardMemoryAcknowledgements(filterRiskyTail(input.deltas, {
    onRejected: () => { riskRejected = true; },
  }), input.confirmMemoryAcknowledgement,input.assessMemoryAcknowledgement, { feedback: input.memoryFeedback, feedbackOnly: input.memoryFeedbackOnly, resolveFeedback:input.resolveMemoryFeedback });
  const observedDeltas = (async function* () {
    for await (const delta of guardedDeltas) {
      input.signal?.throwIfAborted();
      if (!receivedFirstDelta) { receivedFirstDelta = true; input.onFirstDelta?.(); }
      yield delta;
    }
  })();
  for await (const delta of groundedOptionalQuestion(answerOpening(observedDeltas, input.currentUserText, input.signal, () => riskRejected), input, () => riskRejected, () => { optionalQuestionOmitted = true; })) {
    input.signal?.throwIfAborted();
    await projectSegments(contentStream.push(delta));
  }
  if (riskRejected) {
    await audioTail.catch(() => undefined);
    throw new Error("请求被上游安全策略拒绝");
  }
  await projectSegments(contentStream.finish());
  appendSpokenText(markdown.finish());
  flushPending();
  const text = displayedText.trim();
  await audioTail;
  input.signal?.throwIfAborted();
  if (!text && optionalQuestionOmitted) throw new Error("回答没有可展示的内容");
  if (input.onTextComplete) await input.onTextComplete(text, contentSegments);
  return { text, segments: sequence, contentSegments };
}

