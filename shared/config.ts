import {resolveTtsConfig, type TtsProviderId, type TtsKeySource} from './tts/index.js';

export type RuntimeMode = "demo" | "live";

export type RuntimeConfig = {
  mode: RuntimeMode;
  missing: string[];
  providers: {
    primary: "deepseek";
    mimoAvailable: boolean;
    deepseekModel: "deepseek-flash";
    doubaoAvailable: boolean;
    deepseekAvailable: boolean;
  };
};

export type MemoryRuntimeConfig = {
  provider: "volcengine-ark";
  configured: boolean;
  model?: string;
  missing: string[];
};

export type SpeechRuntimeConfig = {
  configured: boolean;
  keySource?: "DOUBAO_SPEECH_API_KEY" | "ARK_API_KEY";
  asrConfigured: boolean;
  ttsConfigured: boolean;
  ttsProvider: TtsProviderId | 'unsupported';
  ttsKeySource?: TtsKeySource;
  voiceName: string;
  missing: string[];
  asrResourceId: string;
  ttsResourceId: string;
  speaker: string;
};

export function resolveMemoryRuntimeConfig(
  env: Record<string, string | undefined>,
): MemoryRuntimeConfig {
  const required = ["ARK_API_KEY", "ARK_EMBEDDING_MODEL"] as const;
  const missing = required.filter((key) => !env[key]?.trim());
  return {
    provider: "volcengine-ark",
    configured: missing.length === 0,
    model: env.ARK_EMBEDDING_MODEL?.trim() || undefined,
    missing,
  };
}

export function resolveSpeechRuntimeConfig(
  env: Record<string, string | undefined>,
): SpeechRuntimeConfig {
  const dedicatedKey = env.DOUBAO_SPEECH_API_KEY?.trim();
  const arkKey = env.ARK_API_KEY?.trim();
  const keySource = dedicatedKey
    ? "DOUBAO_SPEECH_API_KEY"
    : arkKey
      ? "ARK_API_KEY"
      : undefined;
  const tts = resolveTtsConfig(env);
  const missing = [...(!keySource ? ['DOUBAO_SPEECH_API_KEY'] : []), ...(!tts.configured ? [tts.requiredKey] : [])];
  return {
    configured: Boolean(keySource && tts.configured),
    asrConfigured: Boolean(keySource), ttsConfigured: tts.configured,
    ttsProvider: tts.provider, ttsKeySource: tts.keySource,
    voiceName: tts.voiceName,
    keySource, missing: [...new Set(missing)],
    asrResourceId: env.DOUBAO_ASR_RESOURCE_ID?.trim() || 'volc.seedasr.sauc.duration',
    ttsResourceId: tts.model,
    speaker: tts.speaker,
  };
}

export function resolveRuntimeConfig(
  env: Record<string, string | undefined>,
): RuntimeConfig {
  const deepseekAvailable = Boolean(env.DEEPSEEK_API_KEY?.trim());


  return {
    mode: deepseekAvailable ? "live" : "demo",
    missing: deepseekAvailable ? [] : ["DEEPSEEK_API_KEY"],
    providers: {
      primary: "deepseek",
      mimoAvailable: false,
      deepseekModel: "deepseek-flash",
      doubaoAvailable: false,
      deepseekAvailable,
    },
  };
}
