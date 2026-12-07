import type {TtsConfig} from '../../shared/tts/index.js';

export type TtsSynthesisInput = {
  apiKey: string;
  text: string;
  config: TtsConfig;
  url?: string;
  voiceContext?: string;
  signal?: AbortSignal;
};
export type TtsAdapter = (input: TtsSynthesisInput) => AsyncGenerator<Buffer>;
