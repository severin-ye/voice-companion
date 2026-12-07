'use strict';

// Talks to the installed Flutter process, never to a replacement controller.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

class AgentError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new AgentError(code, message); };
const samePath = (a, b) => path.resolve(a).replaceAll('\\', '/').toLowerCase() === path.resolve(b).replaceAll('\\', '/').toLowerCase();
const hashFile = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function parseArgs(args, environment = process.env) {
  const options = { command: 'status', timeoutMs: 30000, userDataRoot: path.join(environment.USERPROFILE || environment.HOME || '', '.sumoer-companion') };
  let commandSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') continue;
    if (arg === '--help' || arg === '-h') { options.command = 'help'; continue; }
    if (['--exe', '--user-data-dir', '--timeout-ms', '--view', '--expect-version'].includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) fail('INVALID_ARGUMENT', '选项缺少值');
      options[{ '--exe': 'executable', '--user-data-dir': 'userDataRoot', '--timeout-ms': 'timeoutMs', '--view': 'view', '--expect-version': 'expectedVersion' }[arg]] = value;
    } else if (!arg.startsWith('-') && !commandSeen) { options.command = arg; commandSeen = true; }
    else fail('INVALID_ARGUMENT', '未知命令行参数');
  }
  if (!['help', 'start', 'status', 'check', 'diagnose', 'navigate', 'shutdown'].includes(options.command)) fail('UNKNOWN_COMMAND', '不支持此Agent操作');
  options.timeoutMs = Number(options.timeoutMs);
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 500 || options.timeoutMs > 90000) fail('INVALID_ARGUMENT', '超时须为500–90000毫秒');
  if (!path.isAbsolute(options.userDataRoot)) fail('INVALID_ARGUMENT', '数据目录必须是绝对路径');
  options.userDataRoot = path.resolve(options.userDataRoot);
  options.executable = path.resolve(options.executable || path.join(__dirname, '..', '..', 'sumoer.exe'));
  if (path.basename(options.executable).toLowerCase() !== 'sumoer.exe') fail('INVALID_EXECUTABLE', '入口仅控制指定安装中的语音陪伴助手');
  if (options.command === 'navigate' && !['call', 'memory', 'history', 'settings'].includes(options.view)) fail('INVALID_ARGUMENT', '页面须为call、memory、history或settings');
  if (options.expectedVersion && !/^\d+\.\d+\.\d+$/.test(options.expectedVersion)) fail('INVALID_ARGUMENT', '版本须为X.Y.Z');
  return options;
}
function readJson(file, maxBytes = 16384) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) fail('UNSAFE_RECORD', 'Agent记录不符合安全约定');
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
function verifyInstallation(options) {
  try {
    const marker = readJson(path.join(path.dirname(options.executable), 'agent-control.json'));
    if (marker.format !== 1 || marker.protocol !== 'sumoer-agent.v1' || !/^\d+\.\d+\.\d+$/.test(marker.version)) fail('ENTRY_UNAVAILABLE', '该程序尚未提供受支持的Agent入口');
    if (options.expectedVersion && options.expectedVersion !== marker.version) fail('VERSION_MISMATCH', '安装版本不符');
    if (marker.executable !== 'sumoer.exe' || hashFile(options.executable) !== marker.executableSha256 || hashFile(path.join(path.dirname(options.executable), 'data', 'app.so')) !== marker.aotSha256) fail('PAYLOAD_MISMATCH', '安装程序或Dart载荷与入口记录不符');
    return marker;
  } catch (error) {
    if (error instanceof AgentError) throw error;
    fail('ENTRY_UNAVAILABLE', '未找到有效安装入口；不会启动旧版并唤起窗口');
  }
}
function discover(options, marker) {
  try {
    const directory = path.join(options.userDataRoot, 'agent');
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('UNSAFE_RECORD', 'Agent目录不是受支持的私有目录');
    const record = readJson(path.join(directory, 'instance.json'));
    if (record.format !== 1 || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535 || !Number.isInteger(record.pid) || record.pid < 1 || !/^[A-Za-z0-9_-]{40,128}$/.test(record.token || '') || !/^[A-Za-z0-9_-]{16,128}$/.test(record.instanceId || '')) fail('UNSAFE_RECORD', 'Agent实例记录无效');
    if (!samePath(record.executable || '', options.executable) || !/^\d+\.\d+\.\d+$/.test(record.version || '')) fail('INSTANCE_MISMATCH', '当前实例不属于指定的安装路径');
    return record;
  } catch (error) {
    if (error instanceof AgentError) throw error;
    fail('NOT_RUNNING', '未发现运行中的Agent入口');
  }
}
function request(record, command, extra, timeoutMs) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({ command, instanceId: record.instanceId, ...extra }));
    const req = http.request({ host: '127.0.0.1', port: record.port, path: '/v1/command', method: 'POST', agent: false, headers: { Authorization: `Bearer ${record.token}`, 'Content-Type': 'application/json', 'Content-Length': body.length } }, response => {
      let size = 0; const chunks = [];
      response.on('data', chunk => { size += chunk.length; if (size > 1024 * 1024) response.destroy(new AgentError('INVALID_RESPONSE', 'Agent响应超过上限')); else chunks.push(chunk); });
      response.on('error', () => reject(new AgentError('TRANSPORT_ERROR', 'Agent响应中断')));
      response.on('end', () => {
        try {
          if (response.statusCode >= 300 && response.statusCode < 400) fail('INVALID_RESPONSE', 'Agent不允许重定向');
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (value.ok !== true) {
            const code = typeof value.error?.code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value.error.code) ? value.error.code : 'COMMAND_FAILED';
            fail(code, 'Agent操作未通过，请查询客户端状态');
          }
          if (value.instanceId !== record.instanceId || value.pid !== record.pid || value.version !== record.version) fail('INSTANCE_MISMATCH', '响应实例与私有记录不一致');
          if (response.statusCode < 200 || response.statusCode >= 300) fail('COMMAND_FAILED', 'Agent响应未通过HTTP检查');
          resolve(value);
        } catch (error) { reject(error instanceof AgentError ? error : new AgentError('INVALID_RESPONSE', 'Agent响应格式无效')); }
      });
    });
    const timer = setTimeout(() => req.destroy(new AgentError('TIMEOUT', '等待Agent响应超时')), timeoutMs);
    req.once('close', () => clearTimeout(timer));
    req.setTimeout(timeoutMs, () => req.destroy(new AgentError('TIMEOUT', '等待Agent响应超时')));
    req.on('error', error => reject(error instanceof AgentError ? error : new AgentError('NOT_RUNNING', '无法连接记录中的Agent实例')));
    req.end(body);
  });
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function execute(options, dependencies = {}) {
  if (options.command === 'help') return { ok: true, protocol: 'sumoer-agent.v1', commands: ['start', 'status', 'check', 'diagnose', 'navigate --view call|memory|history|settings', 'shutdown'], defaults: { background: true, json: true }, excluded: ['owner-write', 'pairing-write', 'chat-send', 'microphone-start', 'arbitrary-http'] };
  const marker = verifyInstallation(options);
  const isAlive = dependencies.isAlive || alive;
  const pause = dependencies.sleep || sleep;
  const launch = dependencies.spawn || spawn;
  const deadline = Date.now() + options.timeoutMs;
  let record;
  if (options.command === 'start') {
    try {
      record = discover(options, marker);
      if (!isAlive(record.pid)) record = null;
      else {
        const value = await request(record, 'status', {}, Math.min(5000, options.timeoutMs));
        value.installedVersion = marker.version;
        if (record.version !== marker.version) { value.ok = false; value.error = { code: 'RESTART_REQUIRED', message: '运行中的版本与安装版本不同；请先安全退出再后台启动' }; }
        return value;
      }
    } catch (error) { if (error.code !== 'NOT_RUNNING') throw error; }
    const child = launch(options.executable, ['--background', `--sumoer-user-data-dir=${options.userDataRoot}`], { cwd: path.dirname(options.executable), detached: true, windowsHide: true, stdio: 'ignore' });
    // Do not retry a failed launch or terminate an unrelated process.
    let launchFailed = false;
    child.once?.('error', () => { launchFailed = true; }); child.unref?.();
    while (Date.now() < deadline) {
      if (launchFailed) fail('START_FAILED', '后台启动失败');
      try { record = discover(options, marker); if (isAlive(record.pid)) { const value = await request(record, 'status', {}, Math.min(5000, Math.max(500, deadline - Date.now()))); value.installedVersion = marker.version; return value; } }
      catch (error) { if (error.code !== 'NOT_RUNNING') throw error; }
      await pause(150);
    }
    fail('START_TIMEOUT', '后台启动未在期限内发布可用入口');
  }
  record = discover(options, marker);
  if (!isAlive(record.pid)) fail('NOT_RUNNING', '记录中的客户端已经退出');
  const command = options.command === 'check' ? 'diagnose' : options.command === 'navigate' ? 'ui.navigate' : options.command;
  const value = await request(record, command, options.command === 'navigate' ? { page: options.view } : {}, options.timeoutMs);
  value.installedVersion = marker.version;
  if (options.command === 'check') {
    const state = value.result;
    value.check = { passed: value.version === marker.version && state?.connected === true && state?.startup?.phase === 'ready' && state?.renderer?.bound === true && state?.renderer?.firstFrame === true && state?.renderer?.native?.firstFrame === true && state?.renderer?.errorCount === 0 };
    if (!value.check.passed) { value.ok = false; value.error = { code: 'ACCEPTANCE_FAILED', message: '当前客户端连接、启动或页面渲染尚未通过验收' }; }
  }
  if (options.command === 'shutdown') {
    while (isAlive(record.pid) && Date.now() < deadline) await pause(100);
    if (isAlive(record.pid)) fail('SHUTDOWN_TIMEOUT', '客户端尚未完成退出；未执行强杀');
    value.processExited = true;
  }
  return value;
}
async function main(args = process.argv.slice(2)) {
  try {
    const result = await execute(parseArgs(args));
    process.stdout.write(JSON.stringify(result) + '\n');
    return result.ok ? 0 : 1;
  } catch (error) {
    const safe = error instanceof AgentError ? error : new AgentError('INTERNAL_ERROR', 'Agent入口未能完成本次操作');
    process.stdout.write(JSON.stringify({ ok: false, error: { code: safe.code, message: safe.message } }) + '\n');
    return 1;
  }
}
module.exports = { AgentError, parseArgs, verifyInstallation, discover, request, execute, main };
if (require.main === module) main().then(code => { process.exitCode = code; });
