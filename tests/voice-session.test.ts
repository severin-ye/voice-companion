import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceSession } from "../src/lib/voice-session.js";
import type { LocalVoiceDetectorOptions } from "../src/lib/voice-gate.js";
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function environment() {
  const processor = { onaudioprocess: undefined as any, connect: vi.fn(), disconnect: vi.fn() };
  const trackStop = vi.fn(), contextClose = vi.fn();
  class Context {
    currentTime = 0; sampleRate = 48000; destination = {};
    resume = async () => undefined; close = contextClose;
    createMediaStreamSource = () => ({ connect: vi.fn() });
    createScriptProcessor = () => processor;
    createGain = () => ({ gain: { value: 0 }, connect: vi.fn() });
  }
  class Socket extends EventTarget {
    static OPEN = 1; readyState = 1; send = vi.fn(); close = vi.fn();
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
  }
  vi.stubGlobal("AudioContext", Context); vi.stubGlobal("WebSocket", Socket); vi.stubGlobal("window", globalThis);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: trackStop }] }) } });
  const onMessage = vi.fn(), onLevel = vi.fn(), onState = vi.fn();
  const options = { url: "ws://test", sessionId: "fake-detector", provider: "deepseek" as const, sleepMode: false, contextRounds: 10, onMessage, onLevel, onState,
    voiceCues: { preload: async () => undefined, play: vi.fn(), stop: vi.fn() } };
  return { processor, trackStop, contextClose, onMessage, onLevel, onState, options };
}
describe("session local detector lifecycle (explicit fake, no model accuracy claim)", () => {
  it("loads detector before connection, keeps raw level feedback and ignores late model results after stop", async () => {
    const h = environment(); const push = vi.fn(), close = vi.fn(); let callbacks!: LocalVoiceDetectorOptions;
    const factory = vi.fn(async (options: LocalVoiceDetectorOptions) => { callbacks = options; return { push, close }; });
    const session = new VoiceSession({ ...h.options, voiceDetectorFactory: factory }); await session.start();
    const samples = new Float32Array(4096).fill(.01);
    h.processor.onaudioprocess({ inputBuffer: { getChannelData: () => samples } });
    expect(push).toHaveBeenCalledWith(samples, 48000); expect(h.onLevel).toHaveBeenCalled();
    const capture = vi.spyOn((session as any).capture, "push");
    callbacks.onProcessed({ samples: new Float32Array(512), sampleRate: 16000, rms: .1, probability: .9, now: 1234 });
    expect(capture).toHaveBeenCalledOnce(); session.stop();
    callbacks.onProcessed({ samples: new Float32Array(512), sampleRate: 16000, rms: .1, probability: .9, now: 1266 });
    expect(capture).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce(); expect(h.trackStop).toHaveBeenCalledOnce();
  });
  it("stops safely and reports inference failure without a heuristic fallback", async () => {
    const h = environment(); let callbacks!: LocalVoiceDetectorOptions;
    const session = new VoiceSession({ ...h.options, voiceDetectorFactory: async options => { callbacks = options; return { push: vi.fn(), close: vi.fn() }; } });
    await session.start(); callbacks.onError(new Error("bad inference"));
    expect(h.onMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: "error", message: expect.stringContaining("本地人声检测失败") }));
    expect(h.trackStop).toHaveBeenCalledOnce(); expect(h.onState).toHaveBeenLastCalledWith("closed");
  });
  it("releases microphone when model loading fails", async () => {
    const h = environment(); const session = new VoiceSession({ ...h.options, voiceDetectorFactory: async () => { throw new Error("missing local model"); } });
    await expect(session.start()).rejects.toThrow("missing local model"); expect(h.trackStop).toHaveBeenCalledOnce(); expect(h.contextClose).toHaveBeenCalledOnce();
    expect(h.onMessage).toHaveBeenCalledWith({ kind: "error", message: "本地人声检测未能启动，语音已停止，请重新连接" });
    const closedIndex = h.onState.mock.calls.findIndex(([state]) => state === "closed");
    expect(h.onMessage.mock.invocationCallOrder[0]).toBeLessThan(h.onState.mock.invocationCallOrder[closedIndex]);
  });
  it("cancels permission acquisition without opening audio or detector", async () => {
    const h = environment(); let grant!: (value: any) => void;
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = resolve; }) } });
    const factory = vi.fn(); const session = new VoiceSession({ ...h.options, voiceDetectorFactory: factory });
    const pending = session.start(); session.stop(); grant({ getTracks: () => [{ stop: h.trackStop }] });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" }); expect(factory).not.toHaveBeenCalled();
  });
});
