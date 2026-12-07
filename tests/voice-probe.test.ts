import { once } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";
import { describe, expect, it } from "vitest";
import { assertProbeIdentity, isolatedProbeTarget, verifyVoiceWebSocket } from "../scripts/verify-voice-websocket.js";

const runtime = () => ({
  serviceUrl: "http://127.0.0.1:18788", runtimeMode: "isolated-test", state: "ready",
  instanceToken: "test-token", dataIdentity: "test-data", pid: 123, heartbeatAt: new Date().toISOString(),
});

async function withServer(run: (socket: WebSocket) => void, assertion: (url: string) => Promise<void>) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", (socket) => socket.once("message", () => run(socket)));
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  try { await assertion(`ws://127.0.0.1:${address.port}`); }
  finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const user = { type: "transcript", role: "user", final: true, responseId: "r1", text: "问题" };
const partial = { type: "transcript", role: "assistant", final: false, responseId: "r1", text: "回答" };
const audio = { type: "audio", responseId: "r1", audio: "AAA=" };

describe("isolated voice protocol probe", () => {
  it("rejects formal, stale, non-loopback, and mismatched instances before a probe can write", () => {
    for (const patch of [
      { runtimeMode: "desktop" }, { heartbeatAt: "2000-01-01T00:00:00Z" },
      { serviceUrl: "http://example.test:8787" }, { serviceUrl: "http://user:pass@127.0.0.1:8787" },
    ]) expect(() => isolatedProbeTarget({ ...runtime(), ...patch })).toThrow();
    const target = isolatedProbeTarget(runtime());
    const health = { ok: true, instanceToken: "test-token", instance: {
      token: "test-token", pid: 123, mode: "isolated-test", dataIdentity: "test-data",
    } };
    expect(() => assertProbeIdentity(target, health)).not.toThrow();
    for (const patch of [{ pid: 456 }, { mode: "desktop" }, { dataIdentity: "formal-data" }, { token: "other" }]) {
      expect(() => assertProbeIdentity(target, { ...health, instance: { ...health.instance, ...patch } })).toThrow();
    }
  });

  it("waits past provisional text and audio for generation end and the matching final transcript", async () => {
    await withServer((socket) => {
      for (const message of [user, partial, audio]) socket.send(JSON.stringify(message));
      setTimeout(() => socket.send(JSON.stringify({ type: "response_end", responseId: "r1" })), 15);
      socket.once("message", (raw) => {
        expect(JSON.parse(raw.toString())).toEqual({ type: "playback_complete", responseId: "r1" });
        socket.send(JSON.stringify({ ...partial, final: true }));
      });
    }, async (url) => {
      await expect(verifyVoiceWebSocket(url, "AAA=", 1000)).resolves.toBeUndefined();
    });
  });

  it("does not pass when audio arrives but a final reply never arrives", async () => {
    await withServer((socket) => {
      for (const message of [user, audio, partial]) socket.send(JSON.stringify(message));
    }, async (url) => {
      await expect(verifyVoiceWebSocket(url, "AAA=", 100)).rejects.toThrow("超时");
    });
  });

  it.each([
    [user, partial, { ...partial, final: true }],
    [user, partial, { type: "response_end", responseId: "r1" }],
    [user, { ...audio, responseId: "old" }],
    [user, audio, { type: "error", message: "TTS failed" }],
  ])("rejects incomplete, wrong-response or failed sequences %#", async (...messages) => {
    await withServer((socket) => {
      for (const message of messages) socket.send(JSON.stringify(message));
    }, async (url) => {
      await expect(verifyVoiceWebSocket(url, "AAA=", 1000)).rejects.toThrow();
    });
  });
});
