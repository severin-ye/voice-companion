import {AsyncResource} from 'node:async_hooks';

/** A delayed same-input request can reduce provider queueing tails, not guarantee an SLA. */
const FIRST_AUDIO_HEDGE_DELAY_MS = 1_500;

type Attempt = {
  controller: AbortController;
  iterator: AsyncGenerator<Buffer>;
  failed: boolean;
  closing?: Promise<void>;
};

/** Race only first nonempty PCM; after selection, consume exactly that stream. */
export function hedgeSpeechFirstChunk(
  createStream: (signal: AbortSignal) => AsyncGenerator<Buffer>,
  parentSignal?: AbortSignal,
): AsyncGenerator<Buffer> {
  const lifetime = new AbortController();
  const attempts: Attempt[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectFirst: ((error: unknown) => void) | undefined;
  const clearHedge = () => {if (timer !== undefined) {clearTimeout(timer); timer = undefined;}};
  const close = (attempt: Attempt) => {
    if (!attempt.closing) {
      attempt.controller.abort(new DOMException('语音合成请求已取消', 'AbortError'));
      attempt.closing = attempt.iterator.return(undefined).then(() => undefined, () => undefined);
    }
    return attempt.closing;
  };
  const cancel = (reason: unknown) => {
    if (!lifetime.signal.aborted) lifetime.abort(reason);
    clearHedge();
    for (const attempt of attempts) void close(attempt);
    rejectFirst?.(lifetime.signal.reason);
  };
  const onParentAbort = () => cancel(parentSignal!.reason);

  async function* run(): AsyncGenerator<Buffer> {
    parentSignal?.throwIfAborted();
    lifetime.signal.throwIfAborted();
    parentSignal?.addEventListener('abort', onParentAbort, {once: true});
    let settled = false;
    let resolveFirst!: (value: {attempt: Attempt; audio: Buffer}) => void;
    const first = new Promise<{attempt: Attempt; audio: Buffer}>((resolve, reject) => {
      resolveFirst = resolve;
      rejectFirst = error => {if (!settled) {settled = true; reject(error);}};
    });
    const start = () => {
      const controller = new AbortController();
      const attempt: Attempt = {controller, iterator: createStream(controller.signal), failed: false};
      attempts.push(attempt);
      // The probe catches every loser failure; a late loser never reaches the consumer.
      void (async () => {
        try {
          while (true) {
            const next = await attempt.iterator.next();
            if (next.done) throw new Error('豆包语音合成没有返回音频');
            if (!next.value.length) continue;
            if (settled) {void close(attempt); return;}
            lifetime.signal.throwIfAborted();
            settled = true;
            clearHedge();
            for (const other of attempts) if (other !== attempt) void close(other);
            resolveFirst({attempt, audio: next.value});
            return;
          }
        } catch (error) {
          attempt.failed = true;
          if (!settled && attempts.every(value => value.failed)) {
            clearHedge();
            rejectFirst?.(error);
          }
        }
      })();
    };
    try {
      start();
      // Preserve the originating response's usage/budget context for the timer branch too.
      timer = setTimeout(AsyncResource.bind(() => {timer = undefined; if (!settled && !lifetime.signal.aborted) start();}), FIRST_AUDIO_HEDGE_DELAY_MS);
      const selected = await first;
      lifetime.signal.throwIfAborted();
      yield selected.audio;
      while (true) {
        lifetime.signal.throwIfAborted();
        const next = await selected.attempt.iterator.next();
        lifetime.signal.throwIfAborted();
        if (next.done) return;
        if (next.value.length) yield next.value;
      }
    } finally {
      clearHedge();
      parentSignal?.removeEventListener('abort', onParentAbort);
      rejectFirst = undefined;
      await Promise.all(attempts.map(close));
    }
  }

  const iterator = run();
  const originalReturn = iterator.return.bind(iterator);
  const originalThrow = iterator.throw.bind(iterator);
  // AsyncGenerator.return normally queues behind next(); cancel pending fetch/read now.
  iterator.return = value => {cancel(new DOMException('语音消费已结束', 'AbortError')); return originalReturn(value);};
  iterator.throw = error => {cancel(error); return originalThrow(error);};
  return iterator;
}
