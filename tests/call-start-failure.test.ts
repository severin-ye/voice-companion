import { describe, it, expect, vi, beforeEach } from "vitest";
const state = vi.hoisted(() => ({ values: [] as unknown[], fail: false }));
vi.mock("react", () => ({
  useState: (value: unknown) => [value, (next: unknown) => state.values.push(next)],
  useRef: (value: unknown) => ({ current: value }),
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
}));
vi.mock("../src/lib/voice-session.js", () => ({ VoiceSession: class {
  async start() { if (state.fail) throw new Error("麦克风权限被拒绝"); }
  stop() {}
} }));
vi.mock("../src/lib/diagnostics.js", () => ({ reportDiagnostic: () => {} }));
vi.mock("../src/lib/api.js", () => ({ api: { voiceUrl: () => "ws://localhost" } }));
import { useCall } from "../src/lib/use-call.js";

describe("call startup failure", () => {
  beforeEach(() => { state.values = []; state.fail = false; });
  function setup(serviceStatus: string, health?: unknown) {
    const setError = vi.fn();
    const call = useCall({ serviceStatus, health, setError } as unknown as Parameters<typeof useCall>[0]);
    return { call, setError };
  }
  it("rejects an offline call without starting a demo or locking retry", async () => {
    const { call, setError } = setup("offline");
    await call.startCall();
    await call.startCall();
    expect(setError.mock.calls.filter(([text]) => text.includes("配对"))).toHaveLength(2);
    expect(state.values).not.toContain("demo");
    expect(state.values).not.toContain("connecting");
  });
  it("keeps microphone failures distinct and allows another attempt", async () => {
    state.fail = true;
    const { call, setError } = setup("online", { runtime: { mode: "live" }, speech: { configured: true } });
    await call.startCall();
    await call.startCall();
    expect(setError.mock.calls.filter(([text]) => text === "麦克风权限被拒绝")).toHaveLength(2);
    expect(state.values.at(-1)).toBe("idle");
    expect(state.values).not.toContain("demo");
  });
});
