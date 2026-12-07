import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

it("retains tool lifecycle evidence without recording tool arguments", () => {
  expect(normalizeDiagnostic({ event: "agent.tool", fields: { callId: "call-1", kind: "query_memory", state: "completed", arguments: "private input" } })).toEqual({
    event: "agent.tool", fields: { callId: "call-1", kind: "query_memory", state: "completed" },
  });
});
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { diagnosticError, normalizeDiagnostic } from "../shared/diagnostics.js";
import { createDiagnosticLogger } from "../server/diagnostics.js";

const dirs: string[] = [];
afterEach(() => vi.restoreAllMocks());

describe("diagnostic privacy and bounds", () => {
  it("records acoustic decisions and actual processing settings without microphone content", () => {
    expect(normalizeDiagnostic({event:"voice.session",fields:{stage:"speech-start",rms:0.021,voiceEvidence:true,interruptMode:true,echoCancellation:true,noiseSuppression:true,autoGainControl:true,audio:"private pcm",deviceId:"private device",label:"private label"}})?.fields).toEqual({stage:"speech-start",rms:0.021,voiceEvidence:true,interruptMode:true,echoCancellation:true,noiseSuppression:true,autoGainControl:true});
  });
  it("keeps allowlisted finite fields and drops private/invalid values", () => {
    expect(normalizeDiagnostic({ event: "voice.cue", fields: { enabled: true, stage: "first-audio", text: "secret", gain: Infinity, token: "x" } })).toEqual({ event: "voice.cue", fields: { enabled: true, stage: "first-audio" } });
    expect(normalizeDiagnostic({ event: "voice.cue", fields: { reason: "not-enabled", kind: "search-quick", state: "audio_context" } })?.fields).toEqual({ reason: "not-enabled", kind: "search-quick", state: "audio_context" });
    expect(diagnosticError(new Error("PRIVATE"))).toBe("Error");
    expect(diagnosticError("PRIVATE")).toBe("Error");
  });
  it("writes ordered JSONL, rotates and retains bounded files", () => {
    const directory = mkdtempSync(join(tmpdir(), "sumoer-diagnostics-")); dirs.push(directory);
    const logger = createDiagnosticLogger(directory, { maxBytes: 300, maxFiles: 3, version: "5.3.1" });
    logger.log("app.started", { pid: 1 }); logger.log("voice.error", { error: "preload-failed" }); logger.flush();
    logger.log("app.stopped", { started: true }); logger.flush();
    expect(readFileSync(join(directory, "diagnostics.jsonl"), "utf8")).toContain('"event":"app.stopped"');
    for (let sequence = 0; sequence < 20; sequence += 1) { logger.log("voice.cue", { sequence, stage: "started" }); logger.flush(); }
    const files = readdirSync(directory);
    expect(files.sort()).toEqual(["diagnostics.jsonl", "diagnostics.jsonl.1", "diagnostics.jsonl.2"]);
    for (const file of files) expect(statSync(join(directory, file)).size).toBeLessThanOrEqual(300);
  });
  it("swallows filesystem failures and invalid records", () => {
    const directory = mkdtempSync(join(tmpdir(), "sumoer-diagnostics-failure-")); dirs.push(directory);
    const blockedPath = join(directory, "blocked");
    writeFileSync(blockedPath, "not-a-directory");
    const logger = createDiagnosticLogger(blockedPath);
    expect(() => { logger.log("app.started", { pid: 1 }); logger.log("invalid", { text: "secret" }); logger.flush(); }).not.toThrow();
  });
});
