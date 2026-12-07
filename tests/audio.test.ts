import { describe, expect, it } from "vitest";
import { floatToPcm16, pcm16BytesToFloat32, resampleLinear, StreamingLinearResampler } from "../src/lib/audio.js";

describe("voice audio conversion", () => {
  it("resamples adjacent PCM chunks as one continuous stream", () => {
    const resampler = new StreamingLinearResampler(2, 4);
    const first = resampler.push(new Float32Array([0, 1]));
    const second = resampler.push(new Float32Array([2, 3]));

    expect([...first, ...second]).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3]);
  });

  it("resamples browser audio to 16 kHz", () => {
    const source = new Float32Array([0, 0.25, 0.5, 0.75, 1]);
    const output = resampleLinear(source, 48_000, 16_000);

    expect(output.length).toBe(2);
    expect(output[0]).toBeCloseTo(0);
    expect(output[1]).toBeCloseTo(0.75);
  });

  it("clamps float samples before converting to signed PCM16", () => {
    expect(Array.from(floatToPcm16(new Float32Array([-2, 0, 2])))).toEqual([
      -32768, 0, 32767,
    ]);
  });

  it("converts streamed little-endian PCM16 back into Web Audio samples", () => {
    expect(Array.from(pcm16BytesToFloat32(new Uint8Array([
      0x00, 0x80,
      0x00, 0x00,
      0xff, 0x7f,
    ])))).toEqual([-1, 0, 32767 / 32768]);
  });
});
