import { usageErrorCode, startUsageCall, type UsageCallResult } from './usage.js';
export interface BreezeTtsOptions {
  apiKey: string;
  text: string;
  voiceId: string;
  modelId?: string;
  languageCode?: string;
  voiceContext?: string;
  url?: string;
  signal?: AbortSignal;
  networkTimeoutMs?: number;
}

/** Breeze TTS2's pcm output is signed little-endian 16-bit, 24 kHz, mono. */
export function buildBreezeTtsRequest(options: BreezeTtsOptions) {
  for (const key of ['apiKey', 'text', 'voiceId'] as const) {
    if (!options[key]?.trim()) throw new Error(`Breeze TTS requires ${key}`);
  }
  const url = new URL(options.url ?? `https://api.breeze.blue/v1/text-to-speech/${encodeURIComponent(options.voiceId)}/stream`);
  url.searchParams.set('output_format', 'pcm');
  return {
    url: url.toString(),
    headers: { 'xi-api-key': options.apiKey, 'content-type': 'application/json', accept: 'audio/pcm' },
    body: {
      text: options.text,
      model_id: options.modelId ?? 'breeze-tts-2',
      language_code: options.languageCode ?? 'zh',
      ...(options.voiceContext?.trim() ? { instructions: options.voiceContext } : {}),
    },
  };
}

export async function* synthesizeBreezeSpeechStream(options: BreezeTtsOptions): AsyncGenerator<Buffer> {
  const request = buildBreezeTtsRequest(options);
  const timeoutMs = options.networkTimeoutMs ?? 30_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Breeze TTS requires a positive networkTimeoutMs');
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => {
    if (!cleanupPromise && reader) {
      const current = reader;
      cleanupPromise = (async () => {
        try { await current.cancel(); } catch { /* Preserve the original error. */ }
        finally { current.releaseLock(); }
      })();
    }
    return cleanupPromise;
  };
  const abort = () => {
    controller.abort(new Error('Breeze TTS aborted'));
    void cleanup();
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const checkAbort = () => {
    if (controller.signal.aborted) throw controller.signal.reason;
  };
  // Only a pending network operation owns a timer. Yield/backpressure owns none.
  const network = async <T>(operation: () => Promise<T>): Promise<T> => {
    checkAbort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          onAbort = () => reject(controller.signal.reason);
          controller.signal.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => {
            controller.abort(new Error('Breeze TTS network timed out'));
            void cleanup();
          }, timeoutMs);
        }),
        operation(),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
    }
  };
  let usageCall: ReturnType<typeof startUsageCall> | undefined;
  const observed: UsageCallResult = { status: 'cancelled', measurement: 'missing' };
  let outputBytes = 0;
  try {
    checkAbort();
    usageCall = startUsageCall({ provider: 'breeze', service: 'tts', model: request.body.model_id, voice: options.voiceId, inputChars: Array.from(options.text).length, endpointHost: new URL(request.url).hostname });
    const response = await network(() => fetch(request.url, {
      method: 'POST', headers: request.headers, body: JSON.stringify(request.body), signal: controller.signal,
    }));
    observed.httpStatus = response.status;
    observed.requestId = response.headers.get('x-request-id') || response.headers.get('request-id') || undefined;
    checkAbort();
    reader = response.body?.getReader();
    if (!response.ok) {
      const chunks: Uint8Array[] = [];
      let remaining = 4096;
      while (reader && remaining > 0) {
        const result = await network(() => reader!.read());
        checkAbort();
        if (result.done) break;
        const part = result.value.subarray(0, remaining);
        chunks.push(part); remaining -= part.byteLength;
      }
      const detail = Buffer.concat(chunks).toString('utf8');
      const label = response.status === 401 ? 'authentication failed'
        : response.status === 403 ? 'access denied'
        : response.status === 429 ? 'rate limited'
        : response.status >= 500 ? 'service error' : 'request failed';
      throw new Error(`Breeze TTS HTTP ${response.status} ${label}${detail ? `: ${detail}` : ''}`);
    }
    const contentType = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    if (!['audio/pcm', 'audio/x-pcm'].includes(contentType)) {
      throw new Error(`Breeze TTS expected raw PCM, received ${contentType || 'missing content type'}`);
    }
    if (!reader) throw new Error('Breeze TTS returned empty PCM audio');
    let carry: Buffer | undefined;
    let emitted = false;
    while (true) {
      checkAbort();
      const result = await network(() => reader!.read());
      checkAbort();
      if (result.done) break;
      const incoming = Buffer.from(result.value);
      outputBytes += incoming.length;
      const data = carry ? Buffer.concat([carry, incoming]) : incoming;
      const alignedLength = data.length - (data.length % 2);
      carry = alignedLength < data.length ? Buffer.from(data.subarray(alignedLength)) : undefined;
      if (alignedLength > 0) {
        emitted = true;
        checkAbort();
        yield data.subarray(0, alignedLength);
      }
    }
    if (carry) throw new Error('Breeze TTS returned an odd final PCM byte');
    if (!emitted) throw new Error('Breeze TTS returned empty PCM audio');
    observed.status = 'success';
  } catch (error) {
    observed.status = options.signal?.aborted ? 'cancelled' : 'error'; observed.errorCode=usageErrorCode(error,options.signal,observed.httpStatus);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error((message.startsWith('Breeze') ? message : `Breeze TTS: ${message}`).split(options.apiKey).join('[redacted]'));
  } finally {
    if (outputBytes) { observed.usage = { outputBytes, outputAudioMs: outputBytes / 48 }; observed.measurement = 'local'; }
    usageCall?.finish(observed);
    options.signal?.removeEventListener('abort', abort);
    await cleanup();
    controller.abort();
  }
}
