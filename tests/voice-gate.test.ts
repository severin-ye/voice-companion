import { describe, expect, it } from "vitest";
import { AdaptiveVoiceGate, VoiceUtteranceAccumulator } from "../src/lib/voice-gate.js";
import * as voiceGate from "../src/lib/voice-gate.js";

describe("adaptive voice gate", () => {
  it("coalesces acoustic fragments into one logical utterance across a natural pause", () => {
    const accumulator = new VoiceUtteranceAccumulator();
    accumulator.append(new Uint8Array([1, 2]), 1_000);
    accumulator.append(new Uint8Array([3, 4, 5]), 1_900);

    expect(accumulator.take()).toEqual({
      audio: new Uint8Array([1, 2, 3, 4, 5]),
      endedAt: 1_900,
    });
    expect(accumulator.take()).toBeUndefined();
  });

  it("ignores steady background noise and a single loud spike", () => {
    const gate = new AdaptiveVoiceGate();
    for (let time = 0; time < 1_000; time += 80) {
      expect(gate.push(0.008, time)).toBe("idle");
    }
    expect(gate.push(0.05, 1_040)).toBe("idle");
    expect(gate.push(0.008, 1_120)).toBe("idle");
  });

  it("starts only after continuous speech and finishes after real silence", () => {
    const gate = new AdaptiveVoiceGate();
    expect(gate.push(0.04, 0)).toBe("idle");
    expect(gate.push(0.04, 90)).toBe("idle");
    expect(gate.push(0.04, 180)).toBe("start");
    expect(gate.push(0.04, 450)).toBe("continue");
    expect(gate.push(0.005, 900)).toBe("continue");
    expect(gate.push(0.005, 1_400)).toBe("finish");
  });

  it("does not finalize an utterance on a short conversational pause", () => {
    const gate = new AdaptiveVoiceGate();
    gate.push(0.04, 0);
    gate.push(0.04, 90);
    expect(gate.push(0.04, 180)).toBe("start");
    expect(gate.push(0.005, 650)).toBe("continue");
    expect(gate.push(0.04, 720)).toBe("continue");
    expect(gate.push(0.005, 1_300)).toBe("continue");
    expect(gate.push(0.005, 1_450)).toBe("finish");
  });

  it("can require human evidence only while a local cue is audible", () => {
    const gate = new AdaptiveVoiceGate();
    expect(gate.push(0.05, 0, false, true)).toBe("idle");
    expect(gate.push(0.05, 80, false, true)).toBe("idle");
    expect(gate.push(0.05, 160, false, true)).toBe("idle");
    expect(gate.push(0.05, 240, true, true)).toBe("idle");
    expect(gate.push(0.05, 320, true, true)).toBe("idle");
    expect(gate.push(0.05, 400, true, true)).toBe("start");
  });

  it("can require a longer sustained voice before interrupting playback", () => {
    const gate = new AdaptiveVoiceGate({ consecutiveStartFrames: 5, minThreshold: 0.025 });
    expect(gate.push(0.04, 0)).toBe("idle");
    expect(gate.push(0.04, 80)).toBe("idle");
    expect(gate.push(0.04, 160)).toBe("idle");
    expect(gate.push(0.04, 240)).toBe("idle");
    expect(gate.push(0.04, 320)).toBe("start");
  });

  it("requires six consecutive 32 ms model-positive frames regardless of loudness", () => {
    const gate = new AdaptiveVoiceGate(voiceGate.INTERRUPT_VOICE_GATE_OPTIONS);
    for (let frame = 0; frame < 5; frame++) expect(gate.push(0.001, frame * 32, true)).toBe("idle");
    expect(gate.push(0.001, 160, true)).toBe("start");
    // Loud non-speech must not keep a speech segment open.
    expect(gate.push(0.8, 864, false)).toBe("finish");
  });
  it("rejects sustained model-negative audio and short positive bursts", () => {
    const gate = new AdaptiveVoiceGate(voiceGate.INTERRUPT_VOICE_GATE_OPTIONS);
    for (let frame = 0; frame < 100; frame++) expect(gate.push(0.8, frame * 32, false)).toBe("idle");
    for (let frame = 0; frame < 4; frame++) expect(gate.push(0.8, 3200 + frame * 32, true)).toBe("idle");
    expect(gate.push(0.8, 3328, false)).toBe("idle");
    expect(gate.hasPendingOnset).toBe(false);
  });
});
