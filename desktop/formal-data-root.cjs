const path = require('node:path');
const FORMAL_STORE_DIRECTORY = '.sumoer-companion';
const absolute = (value) => typeof value === 'string' && value.trim().length > 0 && path.isAbsolute(value) && (process.platform !== 'win32' || /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(value));

// Keep formal data outside AppData, which packaged Windows hosts can virtualize.
// The legacy first argument is intentionally ignored for Electron compatibility.
function resolveFormalUserDataDir(_legacyAppData, environment = process.env) {
  const profile = environment.USERPROFILE;
  if (!absolute(profile)) {
    throw new Error('USERPROFILE 必须是绝对路径，拒绝猜测正式数据目录');
  }
  return path.join(path.resolve(profile), FORMAL_STORE_DIRECTORY);
}

function resolveBackendUserDataDir(override, environment = process.env) {
  if (override !== undefined) {
    if (!absolute(override)) {
      throw new Error('受控数据目录必须是绝对路径');
    }
    return path.resolve(override);
  }
  return resolveFormalUserDataDir(undefined, environment);
}

module.exports = { FORMAL_STORE_DIRECTORY, resolveFormalUserDataDir, resolveBackendUserDataDir };
