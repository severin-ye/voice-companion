import type {TtsProviderDefinition} from './types.js';

export const doubao = {
  keySources: ['DOUBAO_SPEECH_API_KEY', 'ARK_API_KEY'],
  modelEnv: 'DOUBAO_TTS_RESOURCE_ID', defaultModel: 'seed-tts-2.0',
  speakerEnv: 'DOUBAO_TTS_SPEAKER', defaultSpeaker: 'zh_female_xiaohe_uranus_bigtts',
  urlEnv: 'DOUBAO_TTS_URL', voiceName: () => '豆包语音',
  missingKeyMessage: '尚未配置豆包 TTS API Key',
} as const satisfies TtsProviderDefinition;
