import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadServerConfig } from './server-config.mjs';

try {
  const env = loadServerConfig(process.env,path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'));
  const host = env.SUMOER_LISTEN_HOST === '::1' || env.SUMOER_LISTEN_HOST === '::' ? '[::1]' : '127.0.0.1';
  const response = await fetch(`http://${host}:${env.SUMOER_PORT}/api/connection`, {
    headers:{'X-Sumoer-Access':env.SUMOER_ACCESS_TOKEN}, signal:AbortSignal.timeout(5000), redirect:'error',
  });
  const body = await response.json();
  if (!response.ok || body.instance?.mode !== 'server' || !body.instance?.storeId) throw Error('not-ready');
  console.log(JSON.stringify({ok:true,version:body.appVersion,mode:body.instance.mode}));
} catch { console.error('服务器健康检查失败'); process.exitCode=1; }
