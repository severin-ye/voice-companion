const {readMemoryBackupView}=require('../desktop/memory-view.cjs');
const arg=name=>process.argv.find(value=>value.startsWith(`--${name}=`))?.slice(name.length+3);
readMemoryBackupView({userDataRoot:arg('user-data-root'),generation:arg('generation')}).then(value=>process.stdout.write(JSON.stringify(value)+'\n')).catch(()=>{process.stderr.write('完整本地副本暂时无法读取，原件保留\n');process.exitCode=1;});
