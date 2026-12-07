// Usage: node scripts/reconcile-desktop-data.cjs ABSOLUTE_PRIVATE_CONFIG.json
// Configuration and exception details may contain private paths; never echo them.
const fs = require('node:fs');
const path = require('node:path');
const { reconcileDesktopData } = require('../desktop/data-reconciliation.cjs');
async function main() {
  if (process.argv.length !== 3 || !path.isAbsolute(process.argv[2])) throw new Error('CONFIG_PATH_REQUIRED');
  const options = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const result = await reconcileDesktopData(options);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
main().catch(error => {
  const safe = new Set(['CONFIG_PATH_REQUIRED', 'ABSOLUTE_ROOTS_REQUIRED', 'TARGET_EXISTS', 'ROOTS_MUST_BE_DISJOINT', 'INVALID_DATA_IDENTITY', 'INVALID_CONFLICT_POLICY', 'SOURCE_CHANGED', 'UNRESOLVED_DATA_CONFLICTS', 'SCHEMA_MISMATCH', 'REQUIRED_SOURCE_FILE_MISSING', 'REQUIRED_SOURCE_FILE_EMPTY', 'UNSAFE_SOURCE_FILE', 'SQLITE_QUICK_CHECK_FAILED']);
  process.stderr.write((safe.has(error.code || error.message) ? error.code || error.message : 'RECOVERY_FAILED_PRIVATE_DETAILS_SUPPRESSED') + '\n');
  process.exitCode = 1;
});
