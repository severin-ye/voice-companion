import {synthesizeCosyVoiceSpeechStream} from '../cosyvoice-speech.js';
import type {TtsAdapter} from './types.js';

export const synthesizeCosyVoice: TtsAdapter = input => synthesizeCosyVoiceSpeechStream({
  apiKey: input.apiKey, text: input.text, voice: input.config.speaker,
  model: input.config.model, url: input.url, signal: input.signal,
});
