import { describe, expect, it, vi } from "vitest";
import { recoverService } from "../src/lib/service-recovery.js";

describe("service recovery", () => {
  it("retries after an offline shell starts before the core service", async () => {
    vi.useFakeTimers();
    const load = vi
      .fn<() => Promise<{ historyCount: number }>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ historyCount: 18 });
    const onDisconnected = vi.fn();
    const onConnected = vi.fn();

    const stop = recoverService({ load, onConnected, onDisconnected, retryMs: 2_000, pollMs: 10_000 });
    await vi.runAllTicks();
    await Promise.resolve();

    expect(onDisconnected).toHaveBeenCalledOnce();
    expect(onConnected).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);

    expect(load).toHaveBeenCalledTimes(2);
    expect(onConnected).toHaveBeenCalledWith({ historyCount: 18 });
    stop();
    vi.useRealTimers();
  });

  it("keeps checking after a successful connection so a later service exit is visible", async () => {
    vi.useFakeTimers();
    const load = vi.fn<() => Promise<string>>()
      .mockResolvedValueOnce("online")
      .mockRejectedValueOnce(new Error("stopped"));
    const onConnected = vi.fn();
    const onDisconnected = vi.fn();
    const stop = recoverService({ load, onConnected, onDisconnected, pollMs: 5_000, retryMs: 2_000 });
    await vi.runAllTicks();
    await Promise.resolve();
    expect(onConnected).toHaveBeenCalledWith("online");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onDisconnected).toHaveBeenCalledOnce();
    stop();
    vi.useRealTimers();
  });
});
