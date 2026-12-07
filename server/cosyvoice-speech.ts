import { usageErrorCode, startUsageCall, type UsageCallResult } from './usage.js';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

export interface CosyVoiceTtsOptions {
  apiKey: string;
  text: string;
  voice?: string;
  model?: string;
  url?: string;
  signal?: AbortSignal;
  networkTimeoutMs?: number;
}

// Raw signed 16-bit LE, mono, 24 kHz. Instruct is deliberately unsupported:
// expressive context must never be appended to the words spoken to the user.
export async function* synthesizeCosyVoiceSpeechStream(options: CosyVoiceTtsOptions): AsyncGenerator<Buffer> {
  let usageCall: ReturnType<typeof startUsageCall> | undefined;
  const observed: UsageCallResult = { status: 'cancelled', measurement: 'missing' };
  let outputBytes = 0;
  let socket: WebSocket | undefined;
  let notify: (() => void) | undefined;
  let failure: Error | undefined;
  const task: { state: 'connecting' | 'starting' | 'streaming' | 'finished' } = { state: 'connecting' };
  const queue: Buffer[] = [];
  let queuedBytes = 0;
  let paused = false;
  // Pause early, with headroom for frames already parsed by ws. maxPayload also
  // bounds an individual frame; the byte guard bounds coalesced incoming frames.
  const highWater = 256 * 1024;
  const lowWater = 128 * 1024;
  const maxQueuedBytes = 2 * 1024 * 1024;
  const taskId = randomUUID();
  const wake = () => { const current = notify; notify = undefined; current?.(); };
  const close = () => {
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
  };
  const fail = (error: unknown) => {
    if (!failure) {
      const raw = error instanceof Error ? error.message : String(error);
      const redacted = options.apiKey ? raw.split(options.apiKey).join('[redacted]') : raw;
      failure = new Error(`CosyVoice TTS: ${redacted.slice(0, 4096)}`);
    }
    wake(); close();
  };
  const abort = () => fail(new Error('aborted'));
  const check = () => {
    if (options.signal?.aborted) abort();
    if (failure) throw failure;
  };
  const send = (action: string, payload: unknown) => {
    check();
    socket!.send(JSON.stringify({ header: { action, task_id: taskId, streaming: 'duplex' }, payload }), error => {
      if (error) fail(error);
    });
  };
  try {
    for (const field of ['apiKey', 'text'] as const) {
      if (!options[field]?.trim()) throw new Error(`requires ${field}`);
    }
    const voice = options.voice ?? 'longfeifei_v3';
    const model = options.model ?? 'cosyvoice-v3-flash';
    if (!voice.trim() || !model.trim()) throw new Error('requires nonempty voice and model');
    const timeoutMs = options.networkTimeoutMs ?? 30_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('requires a positive networkTimeoutMs');
    options.signal?.addEventListener('abort', abort, { once: true });
    check();
    usageCall = startUsageCall({ provider: 'cosyvoice', service: 'tts', model, voice, inputChars: Array.from(options.text).length, endpointHost: new URL(options.url ?? 'wss://dashscope.aliyuncs.com/api-ws/v1/inference').hostname });
    socket = new WebSocket(options.url ?? 'wss://dashscope.aliyuncs.com/api-ws/v1/inference', {
      headers: { Authorization: `Bearer ${options.apiKey}` }, maxPayload: maxQueuedBytes,
    });
    socket.on('error', fail);
    socket.on('unexpected-response', (_request, response) => {
      observed.httpStatus = response.statusCode;
      response.destroy(); fail(new Error(`HTTP ${response.statusCode ?? 'unknown'} request failed`));
    });
    socket.on('close', () => {
      if (task.state !== 'finished' && !failure) fail(new Error('connection closed before task-finished'));
      wake();
    });
    socket.on('open', () => {
      try {
        check(); task.state = 'starting';
        send('run-task', {
          task_group: 'audio', task: 'tts', function: 'SpeechSynthesizer', model,
          parameters: { text_type: 'PlainText', voice, format: 'pcm', sample_rate: 24000, volume: 50, rate: 1, pitch: 1 }, input: {},
        });
        wake();
      } catch (error) { fail(error); }
    });
    socket.on('message', (raw, binary) => {
      try {
        check();
        if (binary) {
          if (task.state !== 'streaming') throw new Error('unexpected PCM before task-started or after task-finished');
          const data = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
          outputBytes += data.length;
          if (queuedBytes + data.length > maxQueuedBytes) throw new Error('PCM queue overflow');
          if (data.length) { queue.push(data); queuedBytes += data.length; }
          if (queuedBytes >= highWater && !paused) { socket!.pause(); paused = true; }
        } else {
          // Control events are small; reject oversized diagnostics before parsing.
          if ((Array.isArray(raw) ? raw.reduce((sum, chunk) => sum + chunk.length, 0) : raw.byteLength) > 64 * 1024) throw new Error('oversized control event');
          const message = JSON.parse(raw.toString());
          const header = message?.header;
          if (!header || header.task_id !== taskId) throw new Error('unexpected task_id');
          if (header.event === 'task-failed') {
            if (task.state === 'finished') throw new Error('unexpected task-failed after task-finished');
            throw new Error(`${String(header.error_code ?? 'task-failed')}: ${String(header.error_message ?? 'synthesis failed')}`);
          }
          if (header.event === 'task-started' && task.state === 'starting') {
            task.state = 'streaming';
            send('continue-task', { input: { text: options.text } });
            send('finish-task', { input: {} });
          } else if (header.event === 'task-finished' && task.state === 'streaming') {
            task.state = 'finished';
          } else if (header.event === 'result-generated' && task.state === 'streaming') {
            // Sentence progress/timestamps are control metadata, never PCM or spoken text.
            if (!['sentence-begin', 'sentence-synthesis', 'sentence-end'].includes(message.payload?.output?.type)) {
              throw new Error('unexpected result-generated type');
            }
          } else {
            throw new Error(`unexpected event ${String(header.event)}`);
          }
        }
        wake();
      } catch (error) { fail(error); }
    });
    let carry: Buffer | undefined;
    let emitted = false;
    while (true) {
      check();
      const incoming = queue.shift();
      if (incoming) {
        queuedBytes -= incoming.length;
        // Resume before awaiting more data, so a paused terminal event cannot
        // deadlock completion. No network timer is owned while yielding.
        if (paused && queuedBytes <= lowWater) { socket.resume(); paused = false; }
        const data = carry ? Buffer.concat([carry, incoming]) : incoming;
        const alignedLength = data.length - data.length % 2;
        carry = alignedLength < data.length ? Buffer.from(data.subarray(alignedLength)) : undefined;
        if (alignedLength) { emitted = true; check(); yield data.subarray(0, alignedLength); }
        continue;
      }
      if (task.state === 'finished') break;
      // Each incoming event wakes this loop and resets the inactivity clock.
      // Consumer backpressure suspends the generator outside this timed wait.
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => fail(new Error('network timed out')), timeoutMs);
        notify = () => { clearTimeout(timer); resolve(); };
      });
    }
    check();
    if (carry) throw new Error('returned an odd final PCM byte');
    if (!emitted) throw new Error('returned empty PCM audio');
    observed.status = 'success';
  } catch (error) {
    observed.status = options.signal?.aborted ? 'cancelled' : 'error'; observed.errorCode=usageErrorCode(error,options.signal,observed.httpStatus);
    fail(error);
    throw failure;
  } finally {
    if (outputBytes) { observed.usage = { outputBytes, outputAudioMs: outputBytes / 48 }; observed.measurement = 'local'; }
    usageCall?.finish(observed);
    options.signal?.removeEventListener('abort', abort);
    queue.length = 0;
    close();
  }
}
