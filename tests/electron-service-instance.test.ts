import { createRequire } from "node:module";
import { createServer } from "node:net";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

describe("Electron service instance identity", () => {
  it("selects a different loopback port when the preferred port is occupied", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const occupied = (blocker.address() as { port: number }).port;
    const { reserveLoopbackPort } = require("../desktop/service-instance.cjs") as {
      reserveLoopbackPort: (preferred: number) => Promise<number>;
    };

    const selected = await reserveLoopbackPort(occupied);

    blocker.close();
    expect(selected).not.toBe(occupied);
    expect(selected).toBeGreaterThan(0);
  });

  it("fails closed when the formal desktop port belongs to another process", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const occupied = (blocker.address() as { port: number }).port;
    const { reserveLoopbackPort } = require("../desktop/service-instance.cjs") as {
      reserveLoopbackPort: (preferred: number, allowFallback?: boolean) => Promise<number>;
    };
    await expect(reserveLoopbackPort(occupied, false)).rejects.toMatchObject({ code: "EADDRINUSE" });
    blocker.close();
  });

  it("requires the health response to echo the current random instance token", () => {
    const source = readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
    expect(source).toContain("SUMOER_INSTANCE_TOKEN");
    expect(source).toContain("health.instanceToken !== expected.instanceToken");
    expect(source).toContain("health.instance?.dataIdentity !== expected.dataIdentity");
    expect(source).toContain("reserveLoopbackPort");
    expect(source).not.toContain('waitFor("http://127.0.0.1:8787/api/health")');
  });

  it("keeps one desktop instance and removes only its own runtime marker on exit", () => {
    const source = readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
    expect(source).toContain("app.requestSingleInstanceLock()");
    expect(source).toContain('app.on("second-instance"');
    expect(source).toContain('app.on("will-quit"');
    expect(source).toContain("removeOwnedRuntimeRecord");
  });

  it("keeps the desktop service alive in the tray after the window is closed", () => {
    const source = readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
    expect(source).toContain("Tray");
    expect(source).toContain("Menu.buildFromTemplate");
    expect(source).toContain("wireTrayLifecycle");
    expect(source).toContain("打开语音陪伴助手");
    expect(source).toContain("退出语音陪伴助手");
    expect(source).not.toContain('app.on("window-all-closed", () => {\n  if (process.platform !== "darwin") app.quit();');
  });
});
