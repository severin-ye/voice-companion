import {synthesizeBreezeSpeechStream} from '../breeze-speech.js';
import type {TtsAdapter} from './types.js';

export const synthesizeBreeze: TtsAdapter = input => synthesizeBreezeSpeechStream({
  apiKey: input.apiKey, text: input.text, voiceId: input.config.speaker,
  modelId: input.config.model, languageCode: 'zh', voiceContext: input.voiceContext,
  url: input.url, signal: input.signal,
});
