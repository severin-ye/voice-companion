import {resolveTtsConfig} from '../shared/tts/index.js';
import {synthesizeConfiguredSpeech as synthesizeSelectedSpeech} from './tts/index.js';
import {hedgeSpeechFirstChunk} from './tts/first-chunk-hedge.js';

/** Only realtime speech opts into a same-provider first-audio hedge. */
export function synthesizeConfiguredSpeech(input: Parameters<typeof synthesizeSelectedSpeech>[0] & {
  hedgeFirstChunk?: boolean;
}): AsyncGenerator<Buffer> {
  if (!input.hedgeFirstChunk || resolveTtsConfig(input.env).provider !== 'doubao') {
    return synthesizeSelectedSpeech(input);
  }
  return hedgeSpeechFirstChunk(signal => synthesizeSelectedSpeech({...input, signal}), input.signal);
}
