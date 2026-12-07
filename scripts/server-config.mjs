import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import Database from 'better-sqlite3';

// SQLite delegates this mutex to the OS, across container PID namespaces, and
// releases it on process death. A PID-only lease cannot prove ownership there.
export function acquireServerLease(dataDir) {
  const db = new Database(path.join(dataDir,'.server-writer-lease.db'),{timeout:0});
  try { db.exec('BEGIN EXCLUSIVE'); }
  catch(error) { db.close(); if(error.code === 'SQLITE_BUSY') throw Object.assign(Error('独立数据目录已有写入服务'),{code:'WRITER_BUSY'}); throw error; }
  return { release() { if(db.open) { db.exec('ROLLBACK'); db.close(); } } };
}

// Resolve before acquiring a lease or opening any store, without desktop fallbacks.
export function loadServerConfig(input, appRoot) {
  const envPath = input.SUMOER_ENV_PATH;
  if (!envPath || !path.isAbsolute(envPath) || !existsSync(envPath)) throw Error('SUMOER_ENV_PATH 必须指向已有的绝对私密配置文件');
  const env = { ...dotenv.parse(readFileSync(envPath)), ...input };
  const data = env.SUMOER_DATA_DIR;
  if (!data || !path.isAbsolute(data)) throw Error('SUMOER_DATA_DIR 必须为独立的绝对数据目录');
  const canonical = value => {
    let base = path.resolve(value); const tail = [];
    while (!existsSync(base)) { tail.unshift(path.basename(base)); const parent = path.dirname(base); if (parent === base) break; base = parent; }
    return path.join(realpathSync(base), ...tail);
  };
  const dataDir = canonical(data);
  if (dataDir.split(/[\\/]/u).some(segment => segment.toLowerCase() === '.sumoer-companion')) throw Error('服务器不可使用正在运行的桌面正式数据目录');
  if (!env.SUMOER_ACCESS_TOKEN || env.SUMOER_ACCESS_TOKEN.trim().length < 32 || /[\r\n]/u.test(env.SUMOER_ACCESS_TOKEN)) throw Error('SUMOER_ACCESS_TOKEN 必须为至少32字符的持久令牌');
  const origins = (env.SUMOER_TRUSTED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (!origins.length) throw Error('SUMOER_TRUSTED_ORIGINS 必须指定 HTTPS 服务地址');
  for (const value of origins) {
    let uri;
    try { uri = new URL(value); } catch { throw Error('SUMOER_TRUSTED_ORIGINS 无效'); }
    if (uri.protocol !== 'https:' || uri.username || uri.password || uri.pathname !== '/' || uri.search || uri.hash) throw Error('SUMOER_TRUSTED_ORIGINS 只允许 HTTPS origin');
  }
  const port = env.SUMOER_PORT ?? '8787';
  if (!/^\d+$/u.test(port) || Number(port) > 65535) throw Error('SUMOER_PORT 必须为0–65535整数');
  const host = env.SUMOER_LISTEN_HOST || '127.0.0.1';
  if (!['127.0.0.1','0.0.0.0','::1','::'].includes(host)) throw Error('SUMOER_LISTEN_HOST 无效');
  for (const [key, filename] of [['SUMOER_MEM0_HISTORY','mem0-history.db'],['SUMOER_MEM0_VECTORS','mem0-vectors.db']]) {
    const expected = path.join(dataDir, filename);
    if (env[key] && canonical(env[key]) !== expected) throw Error(`${key} 不能指向独立数据目录以外的数据库`);
    env[key] = expected;
  }
  if (env.SUMOER_LEGACY_CONVERSATIONS) throw Error('SUMOER_LEGACY_CONVERSATIONS 不允许在线导入；请先完成离线副本迁移');
  const diagnostics = path.join(dataDir,'diagnostics');
  if (env.SUMOER_DIAGNOSTICS_DIR && canonical(env.SUMOER_DIAGNOSTICS_DIR) !== diagnostics) throw Error('SUMOER_DIAGNOSTICS_DIR 必须位于独立数据目录内');
  return { ...env, SUMOER_ENV_PATH: envPath, DOTENV_CONFIG_PATH: envPath,
    DOTENV_CONFIG_OVERRIDE:'false',SUMOER_LEGACY_CONVERSATIONS:'',SUMOER_DIAGNOSTICS_DIR:diagnostics,
    SUMOER_APP_ROOT: path.resolve(appRoot), SUMOER_DATA_DIR: dataDir,
    SUMOER_RUNTIME_MODE:'server', SUMOER_LAN_ENABLED:'1', SUMOER_LISTEN_HOST:host,
    SUMOER_PORT:String(Number(port)), SUMOER_TRUSTED_ORIGINS:origins.join(',') };
}
