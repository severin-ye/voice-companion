import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { AndroidVoiceSession, getAndroidCallSnapshot, isAndroidApp } from "../src/lib/android-voice.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
it("holds native interruption playback through capture and starts the finite ASR timer only after finalize", () => {
  const source = readFileSync("client/android/app/src/main/java/com/severin/sumoer/voice/VoiceEngine.java", "utf8");
  const start = source.slice(source.indexOf("private void speechStart"), source.indexOf("private void attachCandidate"));
  expect(start).toContain("provisionalPause.begin(c.response,id)");
  expect(start).toContain("c.timeoutGeneration++");
  expect(start).not.toContain("control.schedule");
  const finalize = source.slice(source.indexOf("public void onFinalize"), source.indexOf("segmenter.setSensitivity"));
  expect(finalize).toContain("provisionalPause.finalized(candidate.response,id,SystemClock.elapsedRealtime())");
  expect(finalize).toContain("if (remaining<0) remaining=ProvisionalPlaybackPause.RECOGNITION_TIMEOUT_MS");
  expect(finalize).toContain("expireCandidate(id,generation)");
  const expiry = source.slice(source.indexOf("private void expireCandidate"), source.indexOf("private void playbackDiagnostic"));
  expect(expiry).toContain("c.timeoutGeneration!=generation");
  expect(expiry).toContain("provisionalPause.remaining(c.response,id,SystemClock.elapsedRealtime())");
  const abandon = source.slice(source.indexOf("private void abandon"), source.indexOf("private void expireCandidate"));
  expect(abandon).toContain("provisionalPause.release(c.response,id)");
  expect(abandon).toContain("released && c.response.equals(activeResponse) && !cancelled.contains(c.response)");
  const commit = source.slice(source.indexOf("if (decision==InterruptionDecision.Action.COMMIT)"), source.indexOf('} else abandon(uid)'));
  expect(commit).toContain("provisionalPause.clear(id)");
  expect(commit).toContain("player.cancel(); cancelled.add(id)");
  expect(source).not.toContain("resumeUnconfirmed");
});
it("attaches every native socket before capture and the one-time greeting", () => {
  const source = readFileSync("client/android/app/src/main/java/com/severin/sumoer/voice/VoiceEngine.java", "utf8");
  const opened = source.slice(source.indexOf("@Override public void onOpen"), source.indexOf("@Override public void onMessage"));
  const attach = opened.indexOf('send(json("type","session_attach","sessionId",sessionId');
  expect(attach).toBeGreaterThan(opened.indexOf("socket!=ws"));
  expect(attach).toBeLessThan(opened.indexOf("startCapture()"));
  expect(attach).toBeLessThan(opened.indexOf("if (!greeted)"));
  expect(opened).toContain('if (closed || closing) return;');
});
it("consumes session attachment receipts behind the current session and lifetime fence", () => {
  const source = readFileSync("client/android/app/src/main/java/com/severin/sumoer/voice/VoiceEngine.java", "utf8");
  const receipt = source.slice(source.indexOf('if (type.equals("session_attached"))'), source.indexOf('if (cancelled.contains(id)'));
  expect(receipt).toContain("SessionAttachmentPolicy.isEnded(sessionId,message.optString(\"sessionId\"),message.optString(\"status\"),closed || closing)");
  expect(receipt).toContain('fatal("session_ended","本次通话已结束，请重新发起通话")');
  expect(receipt).toContain("return;");
});
function fixture(snapshot?: unknown) {
  const bridge = { postMessage: vi.fn(), onmessage: undefined as undefined | ((event: { data: string }) => void) };
  vi.stubGlobal("window", { __SUMOER_ANDROID__: { version: 1, snapshot }, SumoerAndroidBridge: bridge });
  const options = { url: "wss://phone.example/api/voice", sessionId: "native-session", provider: "deepseek" as const,
    sleepMode: false, contextRounds: 50, autoEnd: true, onMessage: vi.fn(), onState: vi.fn(), onLevel: vi.fn() };
  const event = (payload: unknown) => bridge.onmessage?.({ data: JSON.stringify(payload) });
  return { bridge, options, event };
}
it("starts a native call and forwards parsed messages without creating browser audio", async () => {
  const f = fixture(); expect(isAndroidApp()).toBe(true);
  const voice = new AndroidVoiceSession(f.options); const started = voice.start();
  expect(JSON.parse(f.bridge.postMessage.mock.calls[0][0]).command).toBe("start");
  f.event({ event: "state", state: "connected", sessionId: "native-session", startedAt: 1000 }); await started;
  f.event({ event: "message", sessionId: "native-session", message: { type: "transcript", role: "user", text: "你好", final: true } });
  expect(f.options.onMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: "transcript", text: "你好" }));
  voice.stop("manual"); expect(JSON.parse(f.bridge.postMessage.mock.calls.at(-1)![0])).toMatchObject({ command: "stop", reason: "manual" });
});
it("detaches the page without stopping the foreground service", () => {
  const f = fixture(); const voice = new AndroidVoiceSession(f.options); voice.detach();
  expect(f.bridge.postMessage).not.toHaveBeenCalled();
});
it("restores only a valid native session snapshot and attaches without a second start", async () => {
  const f = fixture({ state: "connected", sessionId: "native-session", startedAt: 1000, config: { url: "wss://phone.example/api/voice" } });
  expect(getAndroidCallSnapshot()?.sessionId).toBe("native-session");
  const voice = new AndroidVoiceSession(f.options); const attached = voice.attach();
  expect(JSON.parse(f.bridge.postMessage.mock.calls[0][0]).command).toBe("attach");
  f.event({ event: "state", state: "connected", sessionId: "native-session" }); await attached;
  voice.detach();
});
it("ignores another call's delayed events and fails explicitly when the bridge is unavailable", async () => {
  const f = fixture(); const voice = new AndroidVoiceSession(f.options); const pending = voice.start();
  f.event({ event: "state", state: "connected", sessionId: "other-session" }); expect(f.options.onState).not.toHaveBeenCalledWith("connected");
  f.event({ event: "error", message: "录音权限被拒绝", sessionId: "native-session" }); await expect(pending).rejects.toThrow("录音权限");
  voice.detach(); vi.stubGlobal("window", { __SUMOER_ANDROID__: { version: 1 } });
  await expect(new AndroidVoiceSession(f.options).start()).rejects.toThrow("原生");
});
it("accepts the service's authoritative session during attach instead of waiting on a stale page ID", async () => {
  const f = fixture(); const onSession = vi.fn();
  const voice = new AndroidVoiceSession({ ...f.options, onSession }); const pending = voice.attach();
  const requestId = JSON.parse(f.bridge.postMessage.mock.calls[0][0]).requestId;
  f.event({ event: "state", state: "connected", requestId, sessionId: "restored-service-session", startedAt: 2000 });
  await pending; expect(onSession).toHaveBeenCalledWith("restored-service-session", 2000);
  f.event({ event: "message", sessionId: "restored-service-session", message: { type: "transcript", role: "user", text: "恢复后的话", final: true } });
  expect(f.options.onMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "恢复后的话" })); voice.detach();
});
