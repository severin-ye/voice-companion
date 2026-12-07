import type {TtsProviderDefinition} from './types.js';

export const breeze = {
  keySources: ['BREEZE_API_KEY'],
  modelEnv: 'BREEZE_TTS_MODEL', defaultModel: 'breeze-tts-2',
  speakerEnv: 'BREEZE_TTS_VOICE_ID', defaultSpeaker: '',
  urlEnv: 'BREEZE_TTS_URL', voiceName: speaker => speaker || '未配置',
  missingKeyMessage: '尚未配置 Breeze TTS API Key',
} as const satisfies TtsProviderDefinition;
