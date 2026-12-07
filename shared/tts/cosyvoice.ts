import type {TtsProviderDefinition} from './types.js';

export const cosyvoice = {
  keySources: ['COSYVOICE_API_KEY', 'DASHSCOPE_API_KEY'],
  modelEnv: 'COSYVOICE_TTS_MODEL', defaultModel: 'cosyvoice-v3-flash',
  speakerEnv: 'COSYVOICE_TTS_VOICE', defaultSpeaker: 'longfeifei_v3',
  urlEnv: 'COSYVOICE_TTS_URL', voiceName: (speaker: string) => speaker === 'longfeifei_v3' ? '龙菲菲' : speaker,
  missingKeyMessage: '尚未配置 CosyVoice API Key',
} as const satisfies TtsProviderDefinition;
