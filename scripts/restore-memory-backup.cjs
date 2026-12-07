const { restoreMemoryBackup } = require('../desktop/memory-restore.cjs');
const arg = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
try {
  const result = restoreMemoryBackup({ userDataRoot: arg('user-data-root'), generation: arg('generation'), expectedStoreId: arg('store-id'), expectedDataIdentity: arg('data-identity') });
  process.stdout.write(JSON.stringify(result) + '\n');
} catch {
  // Never echo paths, source contents or credentials into app diagnostics.
  process.stderr.write('本地副本未通过完整性检查，原有资料未改变\n');
  process.exitCode = 1;
}
