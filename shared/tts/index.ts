import {doubao} from './doubao.js';
import {cosyvoice} from './cosyvoice.js';
import {breeze} from './breeze.js';
import type {TtsEnvironment, TtsProviderDefinition} from './types.js';

export const ttsProviders = {doubao, cosyvoice, breeze} as const satisfies Record<string, TtsProviderDefinition>;
export type TtsProviderId = keyof typeof ttsProviders;
export type TtsKeySource = (typeof ttsProviders)[TtsProviderId]['keySources'][number];
export type TtsConfig = {
  provider: TtsProviderId | 'unsupported';
  configured: boolean;
  keySource?: TtsKeySource;
  requiredKey: string;
  model: string;
  speaker: string;
  voiceName: string;
  urlEnv: string;
  missingKeyMessage: string;
};

export function resolveTtsConfig(env: TtsEnvironment): TtsConfig {
  // Keep unselected legacy installations on their prior default.
  const selected = env.SUMOER_TTS_PROVIDER?.trim().toLowerCase() || 'breeze';
  const provider = Object.hasOwn(ttsProviders, selected) ? selected as TtsProviderId : 'unsupported';
  // Preserve the legacy health fields even for an unsupported selection.
  const definition = provider === 'unsupported' ? doubao : ttsProviders[provider];
  const keySource = provider === 'unsupported' ? undefined : definition.keySources.find(key => env[key]?.trim());
  const speaker = env[definition.speakerEnv]?.trim() || definition.defaultSpeaker;
  const missingSpeaker = provider === 'breeze' && !speaker;
  return {
    provider, configured: Boolean(keySource) && !missingSpeaker, keySource,
    requiredKey: provider === 'unsupported' ? 'SUMOER_TTS_PROVIDER' : keySource && missingSpeaker ? definition.speakerEnv : definition.keySources[0],
    model: env[definition.modelEnv]?.trim() || definition.defaultModel,
    speaker, voiceName: provider === 'unsupported' ? '未配置' : definition.voiceName(speaker),
    urlEnv: definition.urlEnv,
    missingKeyMessage: provider === 'unsupported' ? '不支持的 TTS 提供方配置' : keySource && missingSpeaker ? '尚未配置 Breeze TTS 音色 ID' : definition.missingKeyMessage,
  };
}
