import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_VOICE_CUE_SETTINGS,
  LocalVoiceCuePlayer,
  type SearchCueMode,
  type VoiceCueKind,
} from "../src/lib/voice-cue.js";

type WaveLevel = { peakDb: number; rmsDb: number };

function readPcm16WaveLevel(name: string): WaveLevel {
  const bytes = readFileSync(resolve("public", "voice-cues", `${name}.wav`));
  let offset = 12;
  let bits = 0;
  let data: Buffer | undefined;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === "fmt ") bits = bytes.readUInt16LE(offset + 22);
    if (id === "data") {
      data = bytes.subarray(offset + 8, offset + 8 + size);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  expect(bits).toBe(16);
  expect(data).toBeDefined();
  let peak = 0;
  let energy = 0;
  let count = 0;
  for (let index = 0; index + 1 < data!.length; index += 2) {
    const sample = data!.readInt16LE(index) / 32768;
    peak = Math.max(peak, Math.abs(sample));
    energy += sample * sample;
    count += 1;
  }
  return {
    peakDb: 20 * Math.log10(peak),
    rmsDb: 10 * Math.log10(energy / count),
  };
}

async function renderedGain(action: VoiceCueKind | `search-${SearchCueMode}`): Promise<number> {
  const context = {
    currentTime: 1,
    state: "running",
    destination: {},
    decodeAudioData: vi.fn(async () => ({ duration: 0.4 })),
    createGain: vi.fn(() => {
      const gain = { value: 0 };
      return {
        gain,
        connect: vi.fn(),
      };
    }),
    createBufferSource: vi.fn(() => ({
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      addEventListener: vi.fn(),
    })),
  } as unknown as AudioContext;
  const player = new LocalVoiceCuePlayer(
    DEFAULT_VOICE_CUE_SETTINGS,
    vi.fn(async () => new Response(new ArrayBuffer(8), { status: 200 })) as unknown as typeof fetch,
  );
  await player.preload(context);
  if (action === "ready" || action === "end") player.play(context, action, true);
  else player.startSearchLoop(context, action, action.slice(7) as SearchCueMode, true);
  return (context.createGain as ReturnType<typeof vi.fn>).mock.results[0].value.gain.value;
}

describe("bundled voice cue audibility", () => {
  it("keeps all sleep-profile cues above a conservative audible floor while End stays gentler than Ready", async () => {
    const ready = readPcm16WaveLevel("ready");
    const end = readPcm16WaveLevel("end");
    const quick = readPcm16WaveLevel("search-quick");
    const deep = readPcm16WaveLevel("search-deep");
    const readyGain = await renderedGain("ready");
    const endGain = await renderedGain("end");
    const quickGain = await renderedGain("search-quick");
    const deepGain = await renderedGain("search-deep");
    const db = (gain: number) => 20 * Math.log10(gain);

    expect(ready.rmsDb + db(readyGain)).toBeGreaterThan(-24);
    expect(end.rmsDb + db(endGain)).toBeGreaterThan(-30);
    expect(end.rmsDb + db(endGain)).toBeLessThan(ready.rmsDb + db(readyGain) - 6);
    expect(quick.peakDb + db(quickGain)).toBeGreaterThan(-24);
    expect(deep.peakDb + db(deepGain)).toBeGreaterThan(-27);
    expect(deep.peakDb + db(deepGain)).toBeLessThan(quick.peakDb + db(quickGain) - 2);
  });
});
