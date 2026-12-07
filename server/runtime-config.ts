import { randomUUID } from "node:crypto";

/** Resolve access requirements before creating stores or opening the listener. */
export function resolveServerRuntime(env: NodeJS.ProcessEnv) {
  const host = env.SUMOER_LISTEN_HOST || (env.SUMOER_LAN_ENABLED === "1" ? "0.0.0.0" : "127.0.0.1");
  if (!["127.0.0.1", "0.0.0.0", "::1", "::"].includes(host)) throw new Error("SUMOER_LISTEN_HOST 必须是明确的监听地址");
  if (env.SUMOER_RUNTIME_MODE === "server" && !env.SUMOER_ACCESS_TOKEN) {
    throw new Error("服务器模式必须配置持久的 SUMOER_ACCESS_TOKEN，避免重启后手机配对失效");
  }
  const accessToken = env.SUMOER_ACCESS_TOKEN || randomUUID();
  if (accessToken.length < 32) throw new Error("SUMOER_ACCESS_TOKEN 必须至少32个字符");
  return { host, accessToken };
}
