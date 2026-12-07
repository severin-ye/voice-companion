import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { resampleLinear } from "../src/lib/audio.js";
import { VoiceCapture } from "../src/lib/voice/capture.js";

function humanSpeech(): Float32Array {
  const wav = readFileSync(new URL("./fixtures/voice/voices-human.wav", import.meta.url));
  let offset = 12, sampleRate = 0, pcm: Buffer | undefined;
  while (offset + 8 <= wav.length) {
    const kind = wav.toString("ascii", offset, offset + 4), size = wav.readUInt32LE(offset + 4);
    if (kind === "fmt ") {
      expect(wav.readUInt16LE(offset + 8)).toBe(1);
      expect(wav.readUInt16LE(offset + 10)).toBe(1);
      expect(wav.readUInt16LE(offset + 22)).toBe(16);
      sampleRate = wav.readUInt32LE(offset + 12);
    }
    if (kind === "data") pcm = wav.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size % 2);
  }
  if (!pcm || !sampleRate) throw new Error("Invalid licensed voice fixture");
  return resampleLinear(Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm!.readInt16LE(i * 2) / 32768), sampleRate, 48_000);
}

describe("licensed PCM preservation with explicit model evidence (not model accuracy)", () => {
  for (const [rms, noise] of [[0.12, false], [0.03, false], [0.03, true]] as const) {
    it(`preserves speech PCM with supplied positive evidence at RMS ${rms}, low-pass noise ${noise}`, () => {
      const samples = humanSpeech();
      const originalRms = Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length);
      const starts: Array<{ at: number; interrupt: boolean }> = [];
      let now = 0, state = 0x12345678, filtered = 0;
      const capture = new VoiceCapture({ sessionId: "licensed-voice", metadata: { provider: "deepseek", sleepMode: false, contextRounds: 10 }, connected: () => false, send: vi.fn(), onSpeechStart: interrupt => starts.push({ at: now, interrupt }), onFinalize: vi.fn() });
      const frame = new Float32Array(1536);
      for (let offset = 0; offset < samples.length; offset += frame.length) {
        for (let i = 0; i < frame.length; i++) {
          state = (1664525 * state + 1013904223) >>> 0;
          filtered = 0.998 * filtered + 0.002 * ((state / 0xffffffff) * 2 - 1);
          frame[i] = (samples[offset + i] || 0) * rms / originalRms + (noise ? filtered * 0.7 : 0);
        }
        now += frame.length / 48;
        const level = Math.sqrt(frame.reduce((s, x) => s + x * x, 0) / frame.length);
        capture.push(frame, 48_000, level, true, false, false, now, now >= 640 ? .95 : .01);
      }
      capture.clear();
      expect(starts).toHaveLength(1);
      expect(starts[0].interrupt).toBe(true);
      // Probability is explicitly supplied; browser replay verifies actual model onset.
      expect(starts[0].at).toBeLessThanOrEqual(1200);
    });
  }
});
