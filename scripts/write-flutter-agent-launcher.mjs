import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function writeAgentLauncher(app, version) {
  app = path.resolve(app);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid product version');
  const hash = relative => crypto.createHash('sha256').update(fs.readFileSync(path.join(app, relative))).digest('hex');
  const marker = { format: 1, protocol: 'sumoer-agent.v1', version, executable: 'sumoer.exe', executableSha256: hash('sumoer.exe'), aotSha256: hash('data/app.so') };
  fs.writeFileSync(path.join(app, 'agent-control.json'), JSON.stringify(marker, null, 2) + '\n');
  fs.writeFileSync(path.join(app, 'sumoer-agent.cmd'), '@echo off\r\n"%~dp0backend\\node.exe" "%~dp0backend\\scripts\\sumoer-agent.cjs" %*\r\nexit /b %errorlevel%\r\n');
  return marker;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  console.log(JSON.stringify(writeAgentLauncher(process.argv[2], version)));
}
