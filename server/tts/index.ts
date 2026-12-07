import {resolveTtsConfig, type TtsProviderId} from '../../shared/tts/index.js';
import {synthesizeDoubao} from './doubao.js';
import {synthesizeCosyVoice} from './cosyvoice.js';
import {synthesizeBreeze} from './breeze.js';
import type {TtsAdapter} from './types.js';

/** This registry must implement every provider declared by the shared registry. */
const ttsAdapters = {
  doubao: synthesizeDoubao,
  cosyvoice: synthesizeCosyVoice,
  breeze: synthesizeBreeze,
} satisfies Record<TtsProviderId, TtsAdapter>;

/** Explicit selection: failure or cancellation never switches providers. */
export async function* synthesizeConfiguredSpeech(input: {
  env: NodeJS.ProcessEnv;
  text: string;
  voiceContext?: string;
  signal?: AbortSignal;
}): AsyncGenerator<Buffer> {
  const config = resolveTtsConfig(input.env);
  if (config.provider === 'unsupported' || !config.keySource) throw Error(config.missingKeyMessage);
  yield* ttsAdapters[config.provider]({
    apiKey: input.env[config.keySource]!.trim(), text: input.text, config,
    url: input.env[config.urlEnv], voiceContext: input.voiceContext, signal: input.signal,
  });
}
