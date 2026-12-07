import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import WebSocket, { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { createAccessPolicy, installAccess, isLocalControlRequest } from "../server/access.js";
import { transcribePcm } from "../server/ark-speech.js";
import { DeviceLinks } from '../server/device-links.js';

it('limits desktop controls to an unencrypted loopback socket and a loopback Host', () => {
  const request = (host: string, remoteAddress: string, encrypted = false) => ({ headers: { host }, socket: { remoteAddress, encrypted } }) as unknown as import('node:http').IncomingMessage;
  expect(isLocalControlRequest(request('127.0.0.1:8787', '127.0.0.1'))).toBe(true);
  expect(isLocalControlRequest(request('localhost:8787', '::1'))).toBe(true);
  expect(isLocalControlRequest(request('[::1]:8787', '::ffff:127.0.0.1'))).toBe(true);
  expect(isLocalControlRequest(request('127.0.0.1:8787', '192.168.1.2'))).toBe(false);
  expect(isLocalControlRequest(request('192.168.1.2:8787', '127.0.0.1'))).toBe(false);
  expect(isLocalControlRequest(request('127.0.0.1:8787', '127.0.0.1', true))).toBe(false);
});

it('pairs using the selected hashed device credential and revokes its cookie on desktop takeover', async () => {
  const links = new DeviceLinks({ load: () => undefined, save() {}, onTakeover() {}, endpoints: () => ({}) });
  const a = { id: '11111111-1111-4111-8111-111111111111', name: '小米15', key: 'a'.repeat(43) };
  const b = { id: '22222222-2222-4222-8222-222222222222', name: '测试安卓', key: 'b'.repeat(43) };
  links.enroll(a); links.enroll(b);
  const app = express(); const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const bootstrap = 'bootstrap-token-0123456789abcdef012345';
  const policy = createAccessPolicy(bootstrap, port, {}, { tlsOnly: false, origins: [], credentialMatches: (value) => links.selectedMatches(value) });
  app.use(express.json()); installAccess(app, policy, bootstrap);
  app.get('/api/history', (_req, res) => res.json({ ok: true }));
  const base = `http://127.0.0.1:${port}`;
  const pair = (token: string) => fetch(`${base}/api/access`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
  try {
    expect((await pair(bootstrap)).status).toBe(401);
    expect((await pair(b.key)).status).toBe(401);
    const paired = await pair(a.key); expect(paired.status).toBe(200);
    const cookie = paired.headers.get('set-cookie')!.split(';')[0];
    expect(cookie).toBe(`${policy.cookieName}=${a.key}`);
    expect(links.accessToken({ headers: { cookie } } as import('node:http').IncomingMessage)).toBe(a.key);
    expect((await fetch(`${base}/api/history`, { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await fetch(`${base}/api/history`, { headers: { 'X-Sumoer-Access': b.key } })).status).toBe(401);
    await links.select(b.id);
    expect((await fetch(`${base}/api/history`, { headers: { Cookie: cookie } })).status).toBe(401);
    expect((await fetch(`${base}/api/history`, { headers: { 'X-Sumoer-Access': b.key } })).status).toBe(200);
  } finally { links.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); }
});

it('binds an ephemeral listener without accepting other local ports or changing its cookie boundary', () => {
  const token = 'test-access-token-0123456789abcdef';
  const policy = createAccessPolicy(token, 0, {});
  policy.bindPort(45678);
  const req = (host: string, origin: string) => ({ headers: { host, origin, 'x-sumoer-access': token } }) as unknown as import('node:http').IncomingMessage;
  expect(policy.authorized(req('127.0.0.1:45678', 'http://127.0.0.1:45678'))).toBe(true);
  expect(policy.cookieName).toBe('sumoer_access_45678');
  expect(policy.authorized(req('127.0.0.1:45679', 'http://127.0.0.1:45679'))).toBe(false);
  expect(policy.authorized(req('127.0.0.1:45678', 'http://127.0.0.1:45679'))).toBe(false);
  expect(() => policy.bindPort(45679)).toThrow();
  expect(() => createAccessPolicy(token, 0, {}).bindPort(0)).toThrow();
});

it("pairs HTTP and WebSocket while rejecting unpaired clients and foreign Host/Origin", async () => {
  const app = express(); const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const token = "test-access-token-0123456789abcdef";
  const policy = createAccessPolicy(token, port, {});
  app.use(express.json()); installAccess(app, policy, token);
  app.all("/api/history", (_req, res) => res.json({ ok: true }));
  const ws = new WebSocketServer({ server, verifyClient: ({ req }: { req: import("node:http").IncomingMessage }) => policy.authorized(req) });
  ws.on("connection", (socket) => socket.close());
  const base = `http://127.0.0.1:${port}`;
  try {
    expect((await fetch(`${base}/api/history`)).status).toBe(401);
    expect((await fetch(`${base}/api/history`, { method: "DELETE", headers: { "X-Sumoer-Access": token, Origin: "https://evil.example" } })).status).toBe(403);
    const foreignHost = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/api/history`, { headers: { Host: `evil.example:${port}`, "X-Sumoer-Access": token } }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.on("error", reject); req.end();
    });
    expect(foreignHost).toBe(403);
    const paired = await fetch(`${base}/api/access`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ token }) });
    expect(paired.status).toBe(200);
    expect(paired.headers.get("set-cookie")).toContain("HttpOnly");
    expect(paired.headers.get("set-cookie")).toContain("SameSite=Strict");
    const cookie = paired.headers.get("set-cookie")!.split(";")[0];
    expect((await fetch(`${base}/api/history`, { headers: { Cookie: cookie } })).status).toBe(200);
    expect(createAccessPolicy(token, port + 1, {}).cookieName).not.toBe(policy.cookieName);
    const connect = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(base.replace("http:", "ws:"), { headers });
      socket.once("open", () => { socket.close(); resolve(101); });
      socket.once("unexpected-response", (_req, res) => { res.resume(); resolve(res.statusCode!); });
      socket.once("error", reject);
    });
    expect(await connect({})).toBe(401);
    expect(await connect({ Cookie: cookie, Origin: "https://evil.example" })).toBe(401);
    expect(await connect({ Cookie: cookie, Origin: base })).toBe(101);
  } finally {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("closes in-flight ASR transport promptly on cancellation and rejects premature disconnect", async () => {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const controller = new AbortController();
    const connected = new Promise<WebSocket>((resolve) => server.once("connection", resolve));
    const pending = transcribePcm({ apiKey: "test", pcm: Buffer.alloc(640), url, signal: controller.signal });
    const socket = await connected;
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await closed;
    server.once("connection", (next) => next.close());
    await expect(transcribePcm({ apiKey: "test", pcm: Buffer.alloc(640), url })).rejects.toThrow("连接已关闭");
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

it("permits only explicitly configured HTTPS origins in LAN mode", () => {
  const token = "test-access-token-0123456789abcdef";
  const request = { headers: { host: "sumoer.example", origin: "https://sumoer.example", "x-sumoer-access": token } } as unknown as import("node:http").IncomingMessage;
  expect(createAccessPolicy(token, 8787, {}).authorized(request)).toBe(false);
  expect(createAccessPolicy(token, 8787, { SUMOER_LAN_ENABLED: "1", SUMOER_TRUSTED_ORIGINS: "https://sumoer.example" }).authorized(request)).toBe(true);
  expect(() => createAccessPolicy(token, 8787, { SUMOER_LAN_ENABLED: "1", SUMOER_TRUSTED_ORIGINS: "http://sumoer.example" })).toThrow("HTTPS");
});

it("sets Secure behind the configured HTTPS endpoint without trusting forwarded headers", async () => {
  const app = express(); const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const token = "test-access-token-0123456789abcdef";
  app.use(express.json());
  installAccess(app, createAccessPolicy(token, port, { SUMOER_LAN_ENABLED: "1", SUMOER_TRUSTED_ORIGINS: "https://phone.example" }), token);
  const pair = (host: string, origin: string) => new Promise<{ status: number; cookie: string }>((resolve, reject) => {
    const req = request(`http://127.0.0.1:${port}/api/access`, {
      method: "POST", headers: { Host: host, Origin: origin, "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
    }, (res) => { res.resume(); res.once("end", () => resolve({ status: res.statusCode!, cookie: res.headers["set-cookie"]?.join(";") || "" })); });
    req.once("error", reject); req.end(JSON.stringify({ token }));
  });
  try {
    const remote = await pair("phone.example", "https://phone.example");
    expect(remote.status).toBe(200);
    expect(remote.cookie).toContain("Secure");
    expect(remote.cookie).toMatch(/Max-Age=\d+/u);
    const local = await pair(`127.0.0.1:${port}`, `http://127.0.0.1:${port}`);
    expect(local.cookie).not.toContain("Secure");
    expect(local.cookie).not.toContain("Max-Age");
    expect((await pair("evil.example", "https://phone.example")).status).toBe(403);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
