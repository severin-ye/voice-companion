import { expect, it } from "vitest";
import { resolveServerRuntime } from "../server/runtime-config.js";

it("keeps legacy local/LAN defaults while allowing loopback behind an HTTPS proxy", () => {
  expect(resolveServerRuntime({}).host).toBe("127.0.0.1");
  expect(resolveServerRuntime({ SUMOER_LAN_ENABLED: "1" }).host).toBe("0.0.0.0");
  expect(resolveServerRuntime({ SUMOER_LAN_ENABLED: "1", SUMOER_LISTEN_HOST: "127.0.0.1" }).host).toBe("127.0.0.1");
  expect(() => resolveServerRuntime({ SUMOER_LISTEN_HOST: "public.example" })).toThrow();
});

it("requires a persistent pairing secret for standalone deployment before opening any database", () => {
  expect(() => resolveServerRuntime({ SUMOER_RUNTIME_MODE: "server" })).toThrow("SUMOER_ACCESS_TOKEN");
  expect(() => resolveServerRuntime({ SUMOER_RUNTIME_MODE: "server", SUMOER_ACCESS_TOKEN: "short" })).toThrow();
  const token = "persistent-test-secret-0123456789abcdef";
  expect(resolveServerRuntime({ SUMOER_RUNTIME_MODE: "server", SUMOER_ACCESS_TOKEN: token }).accessToken).toBe(token);
  expect(resolveServerRuntime({}).accessToken.length).toBeGreaterThanOrEqual(32);
});
