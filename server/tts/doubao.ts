import {synthesizeSpeechStream} from '../ark-speech.js';
import type {TtsAdapter} from './types.js';

export const synthesizeDoubao: TtsAdapter = input => synthesizeSpeechStream({
  apiKey: input.apiKey, text: input.text, speaker: input.config.speaker,
  resourceId: input.config.model, voiceContext: input.voiceContext,
  url: input.url, signal: input.signal,
});
