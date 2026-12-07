vi.mock('../server/cosyvoice-speech.js',()=>({synthesizeCosyVoiceSpeechStream:vi.fn(async function*(){yield Buffer.from([3,0]);})}));
import {synthesizeCosyVoiceSpeechStream} from '../server/cosyvoice-speech.js';
import {afterEach,expect,it,vi} from 'vitest';
vi.mock('../server/breeze-speech.js',()=>({synthesizeBreezeSpeechStream:vi.fn(async function*(){yield Buffer.from([1,0]);})}));
vi.mock('../server/ark-speech.js',()=>({synthesizeSpeechStream:vi.fn(async function*(){yield Buffer.from([2,0]);})}));
import {synthesizeConfiguredSpeech} from '../server/speech-synthesis.js';
import {synthesizeBreezeSpeechStream} from '../server/breeze-speech.js';
import {synthesizeSpeechStream} from '../server/ark-speech.js';
afterEach(()=>vi.clearAllMocks());
const collect=async(env:NodeJS.ProcessEnv)=>{const chunks=[];for await(const c of synthesizeConfiguredSpeech({env,text:'你好。',voiceContext:'自然轻声'}))chunks.push(c);return chunks};
it('uses the configured Breeze voice with separate secret and independent instructions',async()=>{
 await collect({BREEZE_API_KEY:'tts',BREEZE_TTS_VOICE_ID:'synthetic-breeze-voice',DOUBAO_SPEECH_API_KEY:'asr'});expect(synthesizeBreezeSpeechStream).toHaveBeenCalledWith(expect.objectContaining({apiKey:'tts',voiceId:'synthetic-breeze-voice',modelId:'breeze-tts-2',languageCode:'zh',text:'你好。',voiceContext:'自然轻声'}));expect(synthesizeSpeechStream).not.toHaveBeenCalled();
});
it('Breeze failure never falls back to Doubao',async()=>{
 vi.mocked(synthesizeBreezeSpeechStream).mockImplementationOnce(async function*(){throw Error('Breeze unavailable')});await expect(collect({BREEZE_API_KEY:'tts',ARK_API_KEY:'asr'})).rejects.toThrow('Breeze unavailable');expect(synthesizeSpeechStream).not.toHaveBeenCalled();
});
it('missing Breeze credentials never substitute the ASR key',async()=>{await expect(collect({ARK_API_KEY:'asr'})).rejects.toThrow('Breeze');expect(synthesizeBreezeSpeechStream).not.toHaveBeenCalled();expect(synthesizeSpeechStream).not.toHaveBeenCalled()});
it('passes the explicitly selected Doubao voice unchanged to its adapter',async()=>{await collect({SUMOER_TTS_PROVIDER:'doubao',DOUBAO_SPEECH_API_KEY:'legacy',DOUBAO_TTS_SPEAKER:'zh_female_vv_uranus_bigtts'});expect(synthesizeSpeechStream).toHaveBeenCalledOnce();expect(synthesizeSpeechStream).toHaveBeenCalledWith(expect.objectContaining({speaker:'zh_female_vv_uranus_bigtts',resourceId:'seed-tts-2.0'}));expect(synthesizeBreezeSpeechStream).not.toHaveBeenCalled();expect(synthesizeCosyVoiceSpeechStream).not.toHaveBeenCalled()});

it('routes explicit CosyVoice selection to V3 Long Feifei without speaking instructions',async()=>{
 await collect({SUMOER_TTS_PROVIDER:'cosyvoice',COSYVOICE_API_KEY:'tts',DOUBAO_SPEECH_API_KEY:'asr'});
 expect(synthesizeCosyVoiceSpeechStream).toHaveBeenCalledWith(expect.objectContaining({apiKey:'tts',text:'你好。',voice:'longfeifei_v3',model:'cosyvoice-v3-flash'}));
 expect(synthesizeCosyVoiceSpeechStream).not.toHaveBeenCalledWith(expect.objectContaining({voiceContext:expect.anything()}));
 expect(synthesizeBreezeSpeechStream).not.toHaveBeenCalled();expect(synthesizeSpeechStream).not.toHaveBeenCalled();
});
it('CosyVoice failure does not switch to another provider',async()=>{
 vi.mocked(synthesizeCosyVoiceSpeechStream).mockImplementationOnce(async function*(){throw Error('CosyVoice unavailable')});
 await expect(collect({SUMOER_TTS_PROVIDER:'cosyvoice',COSYVOICE_API_KEY:'tts',BREEZE_API_KEY:'other',ARK_API_KEY:'asr'})).rejects.toThrow('CosyVoice unavailable');
 expect(synthesizeBreezeSpeechStream).not.toHaveBeenCalled();expect(synthesizeSpeechStream).not.toHaveBeenCalled();
});
it('missing CosyVoice credentials fails before upstream calls',async()=>{
 await expect(collect({SUMOER_TTS_PROVIDER:'cosyvoice',ARK_API_KEY:'asr',BREEZE_API_KEY:'other'})).rejects.toThrow('CosyVoice');
 expect(synthesizeCosyVoiceSpeechStream).not.toHaveBeenCalled();expect(synthesizeBreezeSpeechStream).not.toHaveBeenCalled();expect(synthesizeSpeechStream).not.toHaveBeenCalled();
});

it('keeps parameters and credentials isolated across doubao, cosyvoice, breeze, doubao calls',async()=>{
 const env={DOUBAO_SPEECH_API_KEY:' byte-key ',ARK_API_KEY:'unused',COSYVOICE_API_KEY:' ali-key ',DASHSCOPE_API_KEY:'unused-ali',BREEZE_API_KEY:' breeze-key ',DOUBAO_TTS_SPEAKER:'zh_female_vv_uranus_bigtts',DOUBAO_TTS_RESOURCE_ID:'byte-model',DOUBAO_TTS_URL:'https://byte.test',COSYVOICE_TTS_VOICE:'ali-voice',COSYVOICE_TTS_MODEL:'ali-model',COSYVOICE_TTS_URL:'wss://ali.test',BREEZE_TTS_VOICE_ID:'breeze-voice',BREEZE_TTS_MODEL:'breeze-model',BREEZE_TTS_URL:'https://breeze.test'};
 for(const provider of ['doubao','cosyvoice','breeze','doubao'])await collect({...env,SUMOER_TTS_PROVIDER:provider});
 expect(synthesizeSpeechStream).toHaveBeenCalledTimes(2);
 expect(synthesizeSpeechStream).toHaveBeenNthCalledWith(1,{apiKey:'byte-key',text:'你好。',speaker:'zh_female_vv_uranus_bigtts',resourceId:'byte-model',url:'https://byte.test',voiceContext:'自然轻声',signal:undefined});
 expect(synthesizeSpeechStream).toHaveBeenNthCalledWith(2,vi.mocked(synthesizeSpeechStream).mock.calls[0][0]);
 expect(synthesizeCosyVoiceSpeechStream).toHaveBeenCalledExactlyOnceWith({apiKey:'ali-key',text:'你好。',voice:'ali-voice',model:'ali-model',url:'wss://ali.test',signal:undefined});
 expect(synthesizeBreezeSpeechStream).toHaveBeenCalledExactlyOnceWith({apiKey:'breeze-key',text:'你好。',voiceId:'breeze-voice',modelId:'breeze-model',url:'https://breeze.test',languageCode:'zh',voiceContext:'自然轻声',signal:undefined});
});
it.each(['doubao','cosyvoice','breeze'])('propagates %s cancellation and partial-stream errors without fallback',async(provider)=>{
 const selected=provider==='doubao'?synthesizeSpeechStream:provider==='cosyvoice'?synthesizeCosyVoiceSpeechStream:synthesizeBreezeSpeechStream;
 const signal=AbortSignal.abort();const error=new Error('cancelled-stream');
 vi.mocked(selected).mockImplementationOnce(async function*(){yield Buffer.from([9]);throw error});
 const chunks:Buffer[]=[];
 await expect((async()=>{for await(const chunk of synthesizeConfiguredSpeech({env:{SUMOER_TTS_PROVIDER:provider,ARK_API_KEY:'byte',COSYVOICE_API_KEY:'ali',BREEZE_API_KEY:'breeze'},text:'x',signal}))chunks.push(chunk)})()).rejects.toBe(error);
 expect(chunks).toEqual([Buffer.from([9])]);expect(selected).toHaveBeenCalledWith(expect.objectContaining({signal}));
 for(const adapter of [synthesizeSpeechStream,synthesizeCosyVoiceSpeechStream,synthesizeBreezeSpeechStream])expect(adapter).toHaveBeenCalledTimes(adapter===selected?1:0);
});
it.each([
 ['unknown',{SUMOER_TTS_PROVIDER:'unknown',ARK_API_KEY:'byte',COSYVOICE_API_KEY:'ali',BREEZE_API_KEY:'breeze'},'不支持的 TTS 提供方配置'],
 ['doubao',{SUMOER_TTS_PROVIDER:'doubao',COSYVOICE_API_KEY:'ali',BREEZE_API_KEY:'breeze'},'尚未配置豆包 TTS API Key'],
] as const)('rejects %s before calling any provider',async(_provider,env,message)=>{
 await expect(collect(env)).rejects.toThrow(message);
 for(const adapter of [synthesizeSpeechStream,synthesizeCosyVoiceSpeechStream,synthesizeBreezeSpeechStream])expect(adapter).not.toHaveBeenCalled();
});
