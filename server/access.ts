import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import type { IncomingMessage } from "node:http";
import type { Express } from "express";

export function isLocalControlRequest(request: IncomingMessage): boolean {
  if ((request.socket as import("node:tls").TLSSocket)?.encrypted) return false;
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket?.remoteAddress || "")) return false;
  try { return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(`http://${request.headers.host}`).hostname); } catch { return false; }
}

export function createAccessPolicy(token: string, port: number, env: NodeJS.ProcessEnv, transport?: { tlsOnly: boolean; origins: string[]; credentialMatches?: (value: string) => boolean }) {
  let boundPort = port;
  const cookieName = () => `sumoer_access_${boundPort}`;
  if (token.length < 32) throw new Error("访问令牌必须至少32个字符");
  const hosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
  if (env.SUMOER_LAN_ENABLED === "1") {
    for (const addresses of Object.values(networkInterfaces())) for (const address of addresses || []) {
      hosts.add(address.family === "IPv6" ? `[${address.address}]` : address.address);
    }
  }
  const trustedOrigins = new Set<string>();
  if (env.SUMOER_LAN_ENABLED === "1") for (const value of (env.SUMOER_TRUSTED_ORIGINS || "").split(",").filter(Boolean)) {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("跨设备受信任来源必须是 HTTPS origin，不能包含路径或凭据");
    }
    trustedOrigins.add(url.origin);
  }
  const ports = new Set([String(port)]);
  // An ephemeral listener is bound exactly once, before it accepts requests.
  const bindPort = (actual: number) => {
    if (!Number.isInteger(actual) || actual < 1 || actual > 65535 || (boundPort !== 0 && boundPort !== actual)) throw new Error('Invalid listener port binding');
    ports.delete(String(boundPort)); ports.add(String(actual)); boundPort = actual;
  };
  if (env.SUMOER_RUNTIME_MODE === "development") ports.add("5173");
  const matches = (value: string) => {
    if (transport?.credentialMatches) return transport.credentialMatches(value);
    const actual = Buffer.from(value); const expected = Buffer.from(token);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  const allowedEndpoint = (url: URL) => trustedOrigins.has(url.origin) || (["http:", "https:"].includes(url.protocol)
    && hosts.has(url.hostname) && ports.has(url.port || (url.protocol === "https:" ? "443" : "80")));
  const boundaryAllowed = (request: IncomingMessage) => {
    try {
      const encrypted = Boolean((request.socket as import("node:tls").TLSSocket)?.encrypted);
      if (transport?.tlsOnly) {
        const origin = `https://${request.headers.host}`;
        return encrypted && transport.origins.includes(origin) && (!request.headers.origin || transport.origins.includes(request.headers.origin));
      }
      if (encrypted) return false;
      const host = request.headers.host;
      if (!host || /[\s/@?#]/u.test(host) || !allowedEndpoint(new URL(`http://${host}`)) && !trustedOrigins.has(`https://${host}`)) return false;
      const origin = request.headers.origin;
      if (origin && (origin === "null" || !allowedEndpoint(new URL(origin)))) return false;
      return true;
    } catch { return false; }
  };
  const credential = (request: IncomingMessage): string | undefined => {
    if (!boundaryAllowed(request)) return undefined;
    const header = request.headers["x-sumoer-access"];
    if (typeof header === "string" && matches(header)) return header;
    const name = cookieName();
    const cookie = request.headers.cookie?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
    return cookie && matches(cookie.slice(name.length + 1)) ? cookie.slice(name.length + 1) : undefined;
  };
  // The configured external endpoint determines cookie transport security.
  // Do not trust arbitrary X-Forwarded-Proto supplied by a direct client.
  const requiresSecureCookie = (request: IncomingMessage) => trustedOrigins.has(`https://${request.headers.host}`);
  const authorized = (request: IncomingMessage) => credential(request) !== undefined;
  const scopeIdentity = createHash('sha256').update(JSON.stringify({token, tlsOnly:transport?.tlsOnly, origins:transport?.origins?.slice().sort(), matcher:!!transport?.credentialMatches, trustedOrigins:[...trustedOrigins].sort()})).digest('hex');
  return { matches, credential, authorized, boundaryAllowed, scopeIdentity, get cookieName() { return cookieName(); }, bindPort, requiresSecureCookie };
}

export type AccessSelection = { policy: ReturnType<typeof createAccessPolicy>; token: string };
export function installAccess(app: Express, defaultPolicy: ReturnType<typeof createAccessPolicy>, defaultToken: string, select?: (request: IncomingMessage) => AccessSelection | undefined): void {
  type Grant = { credential: string; scope: string; expires: number };
  const tickets = new Map<string, Grant>(), sessions = new Map<string, Grant>();
  const random = () => randomBytes(32).toString('base64url');
  const prune = (map: Map<string, Grant>, max: number) => { for (const [key, g] of map) if (g.expires <= Date.now()) map.delete(key); while (map.size >= max) map.delete(map.keys().next().value!); };
  app.use((request, response, next) => {
    const { policy, token } = select?.(request) || { policy: defaultPolicy, token: defaultToken };
    if (!policy.boundaryAllowed(request)) { response.status(403).json({ error: "不允许的访问来源" }); return; }
    response.setHeader("Referrer-Policy", "no-referrer");
    if (request.headers.origin) {
      response.setHeader("Access-Control-Allow-Origin", request.headers.origin);
      response.setHeader("Access-Control-Allow-Credentials", "true");
      response.vary("Origin");
    }
    if (request.method === "OPTIONS") {
      response.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type,X-Sumoer-Access");
      response.status(204).end(); return;
    }
    const scope = `${request.secure ? 'https' : 'http'}://${request.headers.host}|${policy.cookieName}|${policy.scopeIdentity}`;
    const cookieName = `sumoer_usage_${policy.cookieName}`;
    const valid = (grant: Grant | undefined) => Boolean(grant && grant.expires > Date.now() && grant.scope === scope && policy.matches(grant.credential));
    if (request.path === '/api/usage/open' && request.method === 'POST') {
      const credential = policy.credential(request);
      if (!credential) { response.status(401).json({ error: '请先连接语音陪伴助手' }); return; }
      prune(tickets, 256); const ticket = random(), expires = Date.now() + 60_000;
      tickets.set(ticket, { credential, scope, expires });
      response.setHeader('Cache-Control', 'no-store'); response.json({ ticket, expiresAt: new Date(expires).toISOString() }); return;
    }
    if (request.path === '/api/usage/session' && request.method === 'POST') {
      const ticket = typeof request.body?.ticket === 'string' ? request.body.ticket : '';
      const grant = tickets.get(ticket); tickets.delete(ticket);
      if (!valid(grant)) { response.status(401).json({ error: '打开链接已失效，请从应用重新打开费用看板' }); return; }
      prune(sessions, 1024); const id = random(), maxAge = 30 * 86400000;
      sessions.set(id, { ...grant!, expires: Date.now() + maxAge });
      response.cookie(cookieName, id, { httpOnly: true, sameSite: 'strict', secure: request.secure || policy.requiresSecureCookie(request), path: '/api/usage', maxAge });
      response.setHeader('Cache-Control', 'no-store'); response.json({ ok: true }); return;
    }
    const usageCookie = request.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const usageAuthorized = request.method === 'GET' && request.path.startsWith('/api/usage/') && valid(sessions.get(usageCookie || ''));
    if (request.path === "/api/access" && request.method === "POST") {
      if (typeof request.body?.token !== "string" || !policy.matches(request.body.token)) {
        response.status(401).json({ error: "配对链接已失效，请使用当前语音陪伴助手服务的配对链接重新打开" }); return;
      }
      const secure = request.secure || policy.requiresSecureCookie(request);
      response.cookie(policy.cookieName, request.body.token, { httpOnly: true, sameSite: "strict", secure, path: "/",
        ...(secure ? { maxAge: 30 * 24 * 60 * 60 * 1000 } : {}) });
      response.setHeader("Cache-Control", "no-store");
      response.json({ ok: true }); return;
    }
    if (request.path.toLowerCase().startsWith("/api/") && !policy.authorized(request) && !usageAuthorized) {
      response.status(401).json({ error: "请使用当前语音陪伴助手实例的配对链接打开页面" }); return;
    }
    next();
  });
}
