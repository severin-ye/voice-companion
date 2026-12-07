import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadServerConfig, acquireServerLease } from './server-config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let lease;
process.once('exit', () => lease?.release());
try {
  const env = loadServerConfig(process.env, root);
  Object.assign(process.env, env);
  fs.mkdirSync(env.SUMOER_DATA_DIR, {recursive:true, mode:0o700});
  const instanceToken = randomUUID();
  lease = acquireServerLease(env.SUMOER_DATA_DIR);
  const identityPath = path.join(env.SUMOER_DATA_DIR, '.server-store.json');
  let identity;
  if (fs.existsSync(identityPath)) {
    identity = JSON.parse(fs.readFileSync(identityPath,'utf8'));
    if (identity.schemaVersion !== 1 || typeof identity.storeId !== 'string' || !/^[\da-f-]{36}$/iu.test(identity.storeId)) throw Error('INVALID_SERVER_STORE');
  } else {
    identity = {schemaVersion:1, storeId:randomUUID()};
    fs.writeFileSync(identityPath, JSON.stringify(identity)+'\n', {flag:'wx', mode:0o600});
  }
  Object.assign(process.env, {SUMOER_INSTANCE_TOKEN:instanceToken,
    SUMOER_STORE_ID:identity.storeId, SUMOER_USER_DATA_ROOT:env.SUMOER_DATA_DIR,
    SUMOER_APP_VERSION:JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).version});
  // No stdin lifetime dependency: systemd and containers normally close stdin.
  const { backendListening } = await import(pathToFileURL(path.join(root,'dist-server/server/index.js')).href);
  const address = await backendListening;
  process.stdout.write('SUMOER_SERVER_READY '+JSON.stringify({mode:'server',
    version:process.env.SUMOER_APP_VERSION, host:address.address, port:address.port,
    pid:process.pid, storeId:identity.storeId})+'\n');
} catch (error) {
  const code = typeof error?.code === 'string' && /^[A-Z_\d]+$/u.test(error.code) ? error.code : 'SERVER_START_FAILED';
  process.stderr.write('SUMOER_SERVER_ERROR '+JSON.stringify({code,
    message:'服务器启动未通过检查；请核对独立目录、配置、固定令牌及端口，不要指向桌面正式数据'})+'\n');
  process.exit(1);
}
