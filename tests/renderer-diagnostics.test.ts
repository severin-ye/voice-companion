import { afterEach, expect, it, vi } from "vitest";
import { reportDiagnostic } from "../src/lib/diagnostics.js";

afterEach(() => vi.restoreAllMocks());

it("sends structured renderer evidence without private fields and cannot break playback", () => {
  const output = vi.spyOn(console, "info").mockImplementation(() => undefined);
  reportDiagnostic("voice.cue", { kind: "ready", stage: "skipped", enabled: false, text: "PRIVATE", token: "SECRET" });
  expect(output).toHaveBeenCalledOnce();
  const line = String(output.mock.calls[0][0]);
  expect(line).toContain('"stage":"skipped"');
  expect(line).not.toMatch(/PRIVATE|SECRET/);
  output.mockImplementation(() => { throw new Error("console unavailable"); });
  expect(() => reportDiagnostic("voice.cue", { stage: "started" })).not.toThrow();
});


it("records real cue disabled and load-failed paths without the error message", async () => {
  const { LocalVoiceCuePlayer, DEFAULT_VOICE_CUE_SETTINGS } = await import("../src/lib/voice-cue.js");
  const output = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const context = { state: "running", currentTime: 1 } as AudioContext;
  const disabled = new LocalVoiceCuePlayer({ ...DEFAULT_VOICE_CUE_SETTINGS, enabled: false });
  expect(disabled.play(context, "ready", false)).toBeUndefined();
  const failed = new LocalVoiceCuePlayer(DEFAULT_VOICE_CUE_SETTINGS, vi.fn(async () => { throw new TypeError("PRIVATE_FETCH_URL"); }) as typeof fetch, { error: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn() });
  await expect(failed.preload(context)).rejects.toThrow("PRIVATE_FETCH_URL");
  const outputText = output.mock.calls.map(call => call[0]).join("\n");
  expect(outputText).toContain('"reason":"disabled"');
  expect(outputText).toContain('"stage":"preload-failed"');
  expect(outputText).toContain('"error":"TypeError"');
  expect(outputText).not.toContain("PRIVATE_FETCH_URL");
});
