import { ReadableStream } from "node:stream/web";
import { streamVoiceReply } from "./reply-stream.js";
import type { AudioFrame } from "@livekit/rtc-node";

type Input = Parameters<typeof streamVoiceReply>[0];
type Result = Awaited<ReturnType<typeof streamVoiceReply>>;
type Chunk = Parameters<Input["onAudio"]>[0];

let preparedSdk: Promise<[typeof import('@livekit/agents'), typeof import('@livekit/rtc-node')]> | undefined;

/** Load native dependencies before accepting audio; never creates a paid turn. */
export function prepareLiveKit() {
  return preparedSdk ??= Promise.all([import('@livekit/agents'), import('@livekit/rtc-node')]).then(sdk => {
    const { initializeLogger, loggerOptions } = sdk[0];
    if (!loggerOptions()) initializeLogger({ pretty: false, level: 'silent' });
    return sdk;
  });
}

/** A single ephemeral SDK turn. App memory/history and device playback receipts stay outside it. */
export async function streamLiveKitVoiceReply(input: Input): Promise<Result> {
  input.signal?.throwIfAborted();
  // Keep the legacy route independent of native SDK loading and initialization.
  const [{ voice, llm }, { AudioFrame }] = await prepareLiveKit();
  const stop = new AbortController();
  let failure: unknown;
  let result: Result | undefined;
  // Keep the SDK's 10-second producer-idle policy, but exclude time spent
  // waiting for the app/device consumer (which deliberately pauses for speech).
  let producerTimer: ReturnType<typeof setTimeout> | undefined;
  let producerStarted = false;
  let consumerWaits = 0;
  const clearProducerTimer = () => { if (producerTimer) clearTimeout(producerTimer); producerTimer = undefined; };
  let rejectFailure!: (error: unknown) => void;
  const failed = new Promise<never>((_, reject) => { rejectFailure = reject; });
  void failed.catch(() => undefined);
  const fail = (error: unknown) => {
    if (failure !== undefined) return;
    failure = error ?? new Error("LiveKit reply failed");
    clearProducerTimer();
    stop.abort(failure);
    rejectFailure(failure);
  };
  const abort = () => fail(input.signal?.reason ?? new DOMException("Aborted", "AbortError"));
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();
  const wait = <T>(promise: PromiseLike<T>): Promise<T> => Promise.race([Promise.resolve(promise), failed]);
  const waitForTts = async <T>(promise: PromiseLike<T>): Promise<T> => {
    // This deadline belongs to one upstream TTS read, so unrelated model text
    // cannot keep a silent synthesizer alive. No read runs while awaiting the
    // app consumer; device pauses therefore do not consume this timeout.
    const timer = setTimeout(() => fail(new Error("语音合成连续 10 秒未返回新内容")), 10_000);
    try { return await wait(promise); }
    finally { clearTimeout(timer); }
  };
  const producerActivity = () => {
    clearProducerTimer();
    if (producerStarted && !consumerWaits && !stop.signal.aborted && !result) {
      producerTimer = setTimeout(() => fail(new Error("语音合成连续 10 秒未返回新内容")), 10_000);
    }
  };
  const feedbackOnly = !!(input.memoryFeedbackOnly && input.memoryFeedback?.trim());
  const metadata = new WeakMap<AudioFrame, { chunk: Chunk; resolve: () => void; reject: (error: unknown) => void }>();
  // Race reads against cancellation, including upstream iterators that ignore AbortSignal.
  async function* cancellable(source: AsyncIterable<string>) {
    const iterator = source[Symbol.asyncIterator]();
    try {
      while (true) {
        stop.signal.throwIfAborted();
        const next = await wait(iterator.next());
        if (next.done) break;
        stop.signal.throwIfAborted();
        yield next.value;
      }
    } finally {
      if (stop.signal.aborted) void iterator.return?.().catch(() => undefined);
    }
  }
  class HandoffOutput extends voice.AudioOutput {
    constructor() { super(24_000); }
    override async captureFrame(frame: AudioFrame) {
      const entry = metadata.get(frame);
      try {
        stop.signal.throwIfAborted();
        if (!entry) throw new Error("LiveKit changed audio frame identity");
        await super.captureFrame(frame);
        consumerWaits++;
        clearProducerTimer();
        try { await wait(Promise.resolve(input.onAudio(entry.chunk))); }
        finally { consumerWaits--; producerActivity(); }
        stop.signal.throwIfAborted();
        entry.resolve();
      } catch (error) {
        entry?.reject(error);
        fail(error);
        throw error;
      } finally {
        metadata.delete(frame);
      }
    }
    override flush() {
      super.flush();
      // This event ONLY releases SDK handoff bookkeeping. It is not a device receipt.
      if (this.pendingPlayoutSegments > 0) {
        this.onPlaybackFinished({ playbackPosition: 0, interrupted: stop.signal.aborted });
      }
    }
    override clearBuffer() { this.flush(); }
  }
  // SDK scheduling requires an LLM capability even when llmNode is overridden.
  // This local adapter cannot call a provider: all inference is the supplied delta stream.
  class SuppliedDeltasLLM extends llm.LLM {
    label() { return "sumoer-supplied-deltas"; }
    chat(): never { throw new Error("Only the custom llmNode may consume supplied deltas"); }
  }
  class ReplyAgent extends voice.Agent {
    constructor() { super({ instructions: "", llm: new SuppliedDeltasLLM(), tts: null, stt: null, vad: null }); }
    override async llmNode(): ReturnType<InstanceType<typeof voice.Agent>["llmNode"]> {
      // The existing feedback-only business path never reads the model iterator.
      const suppliedText = feedbackOnly
        ? { async *[Symbol.asyncIterator]() { yield input.memoryFeedback!; } }
        : input.deltas;
      const iterator = cancellable(suppliedText)[Symbol.asyncIterator]();
      return new ReadableStream<string | import("@livekit/agents").llm.ChatChunk | import("@livekit/agents").FlushSentinel>({
        async pull(controller) {
          try {
            const next = await iterator.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          } catch (error) { fail(error); controller.error(error); }
        },
        cancel() { void iterator.return?.().catch(() => undefined); },
      });
    }
    override async ttsNode(text: ReadableStream<string> | AsyncIterable<string>) {
      const source: AsyncIterable<string> = Symbol.asyncIterator in text
        ? text as AsyncIterable<string>
        : { async *[Symbol.asyncIterator]() {
            const reader = (text as ReadableStream<string>).getReader();
            try {
              while (true) {
                const next = await wait(reader.read());
                if (next.done) break;
                yield next.value;
              }
            } finally { reader.releaseLock(); }
          } };
      return new ReadableStream<AudioFrame>({
        start(controller) {
          producerStarted = true;
          producerActivity();
          // In feedback-only mode the memory guard intentionally ignores its deltas.
          // Drain this ephemeral SDK stream so its text writer can finish as well.
          const drained = feedbackOnly ? (async () => {
            for await (const _text of cancellable(source)) { /* SDK transport only. */ }
          })() : Promise.resolve();
          void drained.catch(fail);
          void streamVoiceReply({
            ...input,
            signal: stop.signal,
            deltas: cancellable(source),
            onTextDelta: (...args) => { producerActivity(); return input.onTextDelta?.(...args); },
            onSegmentEvent: async event => {
              try { producerActivity(); await input.onSegmentEvent?.(event); }
              catch (error) { fail(error); throw error; }
            },
            synthesize: async (...args) => {
              try {
                const audio = await waitForTts(Promise.resolve(input.synthesize(...args)));
                if (Buffer.isBuffer(audio)) return audio;
                return (async function* () {
                  const iterator = audio[Symbol.asyncIterator]();
                  try {
                    while (true) {
                      const next = await waitForTts(iterator.next());
                      if (next.done) break;
                      stop.signal.throwIfAborted();
                      yield next.value;
                    }
                  } catch (error) { fail(error); throw error; }
                  finally { if (stop.signal.aborted) void iterator.return?.().catch(() => undefined); }
                })();
              } catch (error) { fail(error); throw error; }
            },
            onAudio: async (chunk) => {
              try {
              stop.signal.throwIfAborted();
              if (chunk.audio.byteLength % 2) throw new Error("LiveKit requires PCM16 audio");
              const pcm = new Int16Array(chunk.audio.byteLength / 2);
              for (let i = 0; i < pcm.length; i++) pcm[i] = chunk.audio.readInt16LE(i * 2);
              const frame = new AudioFrame(pcm, 24_000, 1, pcm.length);
              producerActivity();
              const captured = new Promise<void>((resolve, reject) => metadata.set(frame, { chunk, resolve, reject }));
              void captured.catch(() => undefined);
              controller.enqueue(frame);
              await wait(captured);
              } catch (error) { fail(error); throw error; }
            },
          }).then(async (value) => {
            await drained;
            result = value;
            clearProducerTimer();
            controller.close();
          }).catch((error) => {
            fail(error);
            try { controller.error(error); } catch { /* SDK may already have cancelled. */ }
          });
        },
        cancel(reason) { if (!result && !stop.signal.aborted) fail(reason ?? new Error("SDK cancelled audio")); },
      });
    }
  }
  const session = new voice.AgentSession({
    vad: null,
    turnHandling: { turnDetection: "manual", interruption: { enabled: false } },
    ttsTextTransforms: null,
    // These SDK wall-clock readers cannot distinguish device backpressure from
    // a stalled producer. The cancellable producer watchdog above owns that
    // deadline; use Node's maximum timer interval for the SDK transport guards.
    ttsReadIdleTimeout: 2_147_483_647,
    forwardAudioIdleTimeout: 2_147_483_647,
  });
  session.output.audio = new HandoffOutput();
  session.output.setTranscriptionEnabled(false);
  session.input.setAudioEnabled(false);
  const closeSession = async () => {
    clearProducerTimer();
    stop.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        session.close(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("LiveKit session close timed out")), 3_000); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  };
  try {
    await wait(session.start({ agent: new ReplyAgent(), record: false }));
    const speech = session.generateReply({ allowInterruptions: false });
    await wait(speech.waitForPlayout());
    if (speech.exception() !== undefined) throw speech.exception();
    if (!result) throw new Error("LiveKit completed without a business reply result");
    return result;
  } catch (error) {
    fail(error);
    throw error;
  } finally {
    input.signal?.removeEventListener("abort", abort);
    try { await closeSession(); } catch (error) { if (failure === undefined) throw error; }
  }
}
