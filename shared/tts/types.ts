export type TtsEnvironment = Record<string, string | undefined>;

/** Browser-safe metadata: names of credentials, never their values. */
export type TtsProviderDefinition = {
  keySources: readonly string[];
  modelEnv: string;
  defaultModel: string;
  speakerEnv: string;
  defaultSpeaker: string;
  urlEnv: string;
  voiceName: (speaker: string) => string;
  missingKeyMessage: string;
};
