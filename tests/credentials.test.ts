import { describe, expect, it } from "vitest";
import {
  mergeEnvFile,
  parseHandoffCredentials,
  resolvePrivateEnvPath,
} from "../shared/credentials.js";

describe("credential migration", () => {
  it("parses the two labeled Markdown lines including a full-width colon", () => {
    const result = parseHandoffCredentials(
      "deepseek = ds-secret\n\n豆包：ark-secret\n",
    );

    expect(result).toEqual({
      DEEPSEEK_API_KEY: "ds-secret",
      ARK_API_KEY: "ark-secret",
    });
  });

  it("keeps the dedicated Doubao speech key separate from the Ark key", () => {
    const result = parseHandoffCredentials(
      "deepseek = ds-secret\n豆包 Ark：ark-secret\n豆包语音 API Key：speech-secret\n",
    );

    expect(result).toEqual({
      DEEPSEEK_API_KEY: "ds-secret",
      ARK_API_KEY: "ark-secret",
      DOUBAO_SPEECH_API_KEY: "speech-secret",
    });
  });

  it("copies the labeled MiMo key into the private runtime configuration", () => {
    const result = parseHandoffCredentials(
      "deepseek：ds-secret\nmimo：mimo-secret\n火山（豆包）：ark-secret\n",
    );

    expect(result.MIMO_API_KEY).toBe("mimo-secret");
  });

  it("merges secrets without deleting existing model configuration", () => {
    const result = mergeEnvFile("ARK_MODEL=ep-chat\nCUSTOM=value\n", {
      DEEPSEEK_API_KEY: "ds-secret",
      ARK_API_KEY: "ark-secret",
    });

    expect(result).toContain("ARK_MODEL=ep-chat");
    expect(result).toContain("CUSTOM=value");
    expect(result).toContain("DEEPSEEK_API_KEY=ds-secret");
    expect(result).toContain("ARK_API_KEY=ark-secret");
  });

  it("uses one Windows user-private runtime location", () => {
    expect(
      resolvePrivateEnvPath({ USERPROFILE: "C:\\Users\\test", APPDATA: "C:\\Users\\test\\AppData\\Roaming" }),
    ).toBe("C:\\Users\\test\\.sumoer-companion\\.env.local");
    expect(() => resolvePrivateEnvPath({ APPDATA: "C:\\Users\\test\\AppData\\Roaming" })).toThrow();
  });
});
