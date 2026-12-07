import { describe, expect, it } from "vitest";
import { parseVoiceMessage } from "../src/lib/voice-message.js";

describe("voice error messages", () => {
  it("validates recovery decisions and preserves both candidate identities", () => {
    for (const [confirmed, reason] of [[true, "speech"], [false, "no_speech"], [false, "recognition_failed"]] as const) {
      const decision = { responseId: "old", utteranceId: "u1", confirmed, reason };
      expect(parseVoiceMessage(JSON.stringify({ type: "interruption_result", ...decision }))).toEqual({ kind: "interruption_result", ...decision });
    }
    for (const bad of [{ confirmed: "false", reason: "no_speech" }, { confirmed: false, reason: "speech" }, { confirmed: true, reason: "no_speech" }]) {
      expect(parseVoiceMessage(JSON.stringify({ type: "interruption_result", responseId: "old", utteranceId: "u1", ...bad }))).toEqual({ kind: "unknown" });
    }
  });
  it("keeps the no-speech error code so the client can suppress isolated noise", () => {
    expect(parseVoiceMessage(JSON.stringify({
      type: "error",
      code: "no_speech",
      message: "没有识别到清晰的人声",
    }))).toEqual({
      kind: "error",
      code: "no_speech",
      message: "没有识别到清晰的人声",
    });
  });

  it("keeps the response identity on a TTS failure", () => {
    expect(parseVoiceMessage(JSON.stringify({
      type: "error",
      code: "speech_error",
      message: "第二段语音合成失败",
      responseId: "reply-2",
    }))).toEqual({
      kind: "error",
      code: "speech_error",
      message: "第二段语音合成失败",
      responseId: "reply-2",
    });
  });

  it("parses the latency stages used by the settings diagnostics", () => {
    expect(parseVoiceMessage(JSON.stringify({
      type: "metrics",
      asrMs: 420,
      modelFirstTokenMs: 310,
      firstAudioMs: 860,
      endToFirstAudioMs: 1320,
    }))).toEqual({
      kind: "metrics",
      asrMs: 420,
      modelFirstTokenMs: 310,
      firstAudioMs: 860,
      endToFirstAudioMs: 1320,
    });
  });

  it("preserves explicit conversation stages on voice status messages", () => {
    expect(parseVoiceMessage(JSON.stringify({
      type: "status",
      state: "thinking",
      stage: "memory",
      responseId: "reply-1",
    }))).toEqual({
      kind: "status",
      state: "thinking",
      stage: "memory",
      responseId: "reply-1",
    });
  });

  it("keeps response identity on streamed PCM audio and playback completion", () => {
    expect(parseVoiceMessage(JSON.stringify({
      type: "audio",
      responseId: "reply-1",
      audio: "AQI=",
      format: "pcm_s16le",
      sampleRate: 24_000,
      sequence: 2,
    }))).toMatchObject({
      kind: "audio",
      responseId: "reply-1",
      format: "pcm_s16le",
      sequence: 2,
    });
    expect(parseVoiceMessage(JSON.stringify({
      type: "response_end",
      responseId: "reply-1",
    }))).toEqual({ kind: "response_end", responseId: "reply-1" });
  });
});
