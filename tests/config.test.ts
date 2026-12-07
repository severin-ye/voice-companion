import { describe, expect, it } from "vitest";
import {
  resolveMemoryRuntimeConfig,
  resolveRuntimeConfig,
  resolveSpeechRuntimeConfig,
} from "../shared/config.js";

describe("runtime configuration", () => {
  it("reports DeepSeek as the only active chat provider", () => {
    const config = resolveRuntimeConfig({ DEEPSEEK_API_KEY: "fallback" });

    expect(config.mode).toBe("live");
    expect(config.providers.primary).toBe("deepseek");
    expect(config.providers.mimoAvailable).toBe(false);
    expect(config.providers.deepseekAvailable).toBe(true);
  });

  it("does not enable chat with an archived MiMo key", () => {
    const config = resolveRuntimeConfig({
      MIMO_API_KEY: "mimo",
      MIMO_MODEL: "mimo-v2.6-flash",
    });

    expect(config.mode).toBe("demo");
    expect(config.missing).toEqual(["DEEPSEEK_API_KEY"]);
    expect(config.providers.mimoAvailable).toBe(false);
  });

  it("keeps Ark voice available without enabling archived Ark chat", () => {
    const config = resolveRuntimeConfig({
      ARK_API_KEY: "ark",
      ARK_MODEL: "doubao-seed-character",
    });

    expect(config.mode).toBe("demo");
    expect(config.missing).toEqual(["DEEPSEEK_API_KEY"]);
    expect(config.providers.doubaoAvailable).toBe(false);
    expect(resolveSpeechRuntimeConfig({ ARK_API_KEY: "ark" })).toMatchObject({asrConfigured:true,ttsConfigured:false,configured:false,missing:['BREEZE_API_KEY']});
  });

  it("uses a dedicated speech key when present and otherwise reuses the Ark key", () => {
    expect(
      resolveSpeechRuntimeConfig({
        ARK_API_KEY: "ark",
        DOUBAO_SPEECH_API_KEY: "speech",
      }),
    ).toMatchObject({ asrConfigured: true, keySource: "DOUBAO_SPEECH_API_KEY" });
    expect(resolveSpeechRuntimeConfig({ ARK_API_KEY: "ark" })).toMatchObject({
      asrConfigured: true,
      keySource: "ARK_API_KEY",
      asrResourceId: "volc.seedasr.sauc.duration",
      ttsProvider: 'breeze',ttsResourceId: 'breeze-tts-2',speaker:'',
    });
  });

  it.each([undefined, "", "   "])("uses Xiaohe 2.0 when no Doubao voice is selected (%j)", (speaker) => {
    expect(resolveSpeechRuntimeConfig({ ARK_API_KEY: "ark",SUMOER_TTS_PROVIDER:'doubao',DOUBAO_TTS_SPEAKER:speaker }).speaker).toBe(
      "zh_female_xiaohe_uranus_bigtts",
    );
  });

  it("preserves an explicitly selected Vivi voice", () => {
    expect(
      resolveSpeechRuntimeConfig({
        ARK_API_KEY: "ark",
        SUMOER_TTS_PROVIDER:'doubao',
        DOUBAO_TTS_SPEAKER: "zh_female_vv_uranus_bigtts",
      }).speaker,
    ).toBe("zh_female_vv_uranus_bigtts");
  });

  it("preserves an explicitly selected non-default TTS voice", () => {
    expect(
      resolveSpeechRuntimeConfig({
        ARK_API_KEY: "ark",
        SUMOER_TTS_PROVIDER:'doubao',
        DOUBAO_TTS_SPEAKER: "zh_female_santongyongns_saturn_bigtts",
      }).speaker,
    ).toBe("zh_female_santongyongns_saturn_bigtts");
  });
  it('requires a Breeze voice ID and retains a separate ASR credential source',()=>{
    expect(resolveSpeechRuntimeConfig({DOUBAO_SPEECH_API_KEY:'asr',BREEZE_API_KEY:'tts',BREEZE_TTS_VOICE_ID:'synthetic-breeze-voice'})).toMatchObject({configured:true,asrConfigured:true,ttsConfigured:true,keySource:'DOUBAO_SPEECH_API_KEY',ttsKeySource:'BREEZE_API_KEY',ttsProvider:'breeze',ttsResourceId:'breeze-tts-2',speaker:'synthetic-breeze-voice',voiceName:'synthetic-breeze-voice'});
    expect(resolveSpeechRuntimeConfig({BREEZE_API_KEY:'tts'})).toMatchObject({configured:false,asrConfigured:false,ttsConfigured:false,missing:['DOUBAO_SPEECH_API_KEY','BREEZE_TTS_VOICE_ID']});
  });
  it('does not use Doubao when Breeze is missing or provider selection is invalid',()=>{
    expect(resolveSpeechRuntimeConfig({ARK_API_KEY:'asr',SUMOER_TTS_PROVIDER:'breeze'})).toMatchObject({configured:false,ttsConfigured:false,missing:['BREEZE_API_KEY']});
    expect(resolveSpeechRuntimeConfig({ARK_API_KEY:'asr',BREEZE_API_KEY:'tts',SUMOER_TTS_PROVIDER:'unknown'})).toMatchObject({configured:false,ttsConfigured:false,missing:['SUMOER_TTS_PROVIDER']});
  });
});

describe("memory configuration", () => {
  it("reports cloud embedding independently from voice credentials", () => {
    expect(
      resolveMemoryRuntimeConfig({
        ARK_API_KEY: "ark",
        ARK_EMBEDDING_MODEL: "doubao-embedding-large-text-250515",
      }),
    ).toEqual({
      provider: "volcengine-ark",
      configured: true,
      model: "doubao-embedding-large-text-250515",
      missing: [],
    });
  });
});


describe('CosyVoice configuration', () => {
  it('selects Long Feifei V3 with an independent dedicated secret', () => {
    expect(resolveSpeechRuntimeConfig({SUMOER_TTS_PROVIDER:'cosyvoice',DOUBAO_SPEECH_API_KEY:'asr',COSYVOICE_API_KEY:'tts',DASHSCOPE_API_KEY:'other'})).toMatchObject({configured:true,ttsProvider:'cosyvoice',ttsKeySource:'COSYVOICE_API_KEY',keySource:'DOUBAO_SPEECH_API_KEY',ttsResourceId:'cosyvoice-v3-flash',speaker:'longfeifei_v3',voiceName:'龙菲菲'});
  });
  it('supports the standard DashScope credential without using it for ASR', () => {
    expect(resolveSpeechRuntimeConfig({SUMOER_TTS_PROVIDER:'cosyvoice',DASHSCOPE_API_KEY:'tts'})).toMatchObject({configured:false,asrConfigured:false,ttsConfigured:true,ttsKeySource:'DASHSCOPE_API_KEY',missing:['DOUBAO_SPEECH_API_KEY']});
  });
  it('does not substitute other providers when the selected CosyVoice key is absent', () => {
    expect(resolveSpeechRuntimeConfig({SUMOER_TTS_PROVIDER:'cosyvoice',ARK_API_KEY:'asr',BREEZE_API_KEY:'other'})).toMatchObject({configured:false,ttsConfigured:false,missing:['COSYVOICE_API_KEY']});
  });
  it('preserves explicit model and voice overrides without mislabelling a custom voice', () => {
    expect(resolveSpeechRuntimeConfig({SUMOER_TTS_PROVIDER:'cosyvoice',COSYVOICE_API_KEY:'tts',COSYVOICE_TTS_MODEL:'custom-model',COSYVOICE_TTS_VOICE:'custom-voice'})).toMatchObject({ttsResourceId:'custom-model',speaker:'custom-voice',voiceName:'custom-voice'});
  });
});
