import {expect,it} from 'vitest';
import {resolveTtsConfig,ttsProviders} from '../shared/tts/index.js';

it('exposes all provider configuration without credential values',()=>{
 expect(Object.keys(ttsProviders).sort()).toEqual(['breeze','cosyvoice','doubao']);
 const config=resolveTtsConfig({SUMOER_TTS_PROVIDER:'doubao',DOUBAO_SPEECH_API_KEY:'private-token',DOUBAO_TTS_SPEAKER:'zh_female_vv_uranus_bigtts'});
 expect(config).toMatchObject({provider:'doubao',keySource:'DOUBAO_SPEECH_API_KEY',speaker:'zh_female_vv_uranus_bigtts',model:'seed-tts-2.0',urlEnv:'DOUBAO_TTS_URL'});
 expect(JSON.stringify(config)).not.toContain('private-token');
});
it.each([
 ['doubao',{DOUBAO_SPEECH_API_KEY:'primary',ARK_API_KEY:'secondary'},'DOUBAO_SPEECH_API_KEY'],
 ['doubao',{DOUBAO_SPEECH_API_KEY:'  ',ARK_API_KEY:'secondary'},'ARK_API_KEY'],
 ['cosyvoice',{COSYVOICE_API_KEY:'primary',DASHSCOPE_API_KEY:'secondary'},'COSYVOICE_API_KEY'],
 ['cosyvoice',{COSYVOICE_API_KEY:'  ',DASHSCOPE_API_KEY:'secondary'},'DASHSCOPE_API_KEY'],
 ['breeze',{BREEZE_API_KEY:'primary',BREEZE_TTS_VOICE_ID:'synthetic-breeze-voice',ARK_API_KEY:'secondary',DASHSCOPE_API_KEY:'other'},'BREEZE_API_KEY'],
] as const)('resolves %s credential precedence from names only', (provider,keys,keySource)=>{
 const config=resolveTtsConfig({...keys,SUMOER_TTS_PROVIDER:` ${provider.toUpperCase()} `});
 expect(config).toMatchObject({provider,keySource,configured:true});
 expect(JSON.stringify(config)).not.toContain('primary');expect(JSON.stringify(config)).not.toContain('secondary');
});
it.each(['constructor','toString','__proto__'])('rejects inherited registry property %s',provider=>{
 expect(resolveTtsConfig({SUMOER_TTS_PROVIDER:provider,ARK_API_KEY:'secret'})).toMatchObject({provider:'unsupported',configured:false,requiredKey:'SUMOER_TTS_PROVIDER',missingKeyMessage:'不支持的 TTS 提供方配置'});
});
