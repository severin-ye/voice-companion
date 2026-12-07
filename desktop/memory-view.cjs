const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {regularTree,hash}=require('./memory-restore.cjs');
async function readMemoryBackupView({userDataRoot,generation}) {
  if(!path.isAbsolute(userDataRoot)||!path.isAbsolute(generation))throw Error('Absolute paths required');
  regularTree(userDataRoot,true);regularTree(generation,true);
  const root=path.join(userDataRoot,'server-memory-backups'),relative=path.relative(root,generation);
  if(!relative||relative.startsWith('..')||path.isAbsolute(relative))throw Error('Wrong memory source');
  const manifestFile=path.join(generation,'manifest.json'),receiptFile=path.join(generation,'receipt.json');
  if(regularTree(manifestFile).size>1024*1024||regularTree(receiptFile).size>4096)throw Error('Invalid memory manifest');
  const bytes=fs.readFileSync(manifestFile),receipt=JSON.parse(fs.readFileSync(receiptFile,'utf8'));
  if(receipt.manifestSha256!==createHash('sha256').update(bytes).digest('hex'))throw Error('Invalid memory receipt');
  const manifest=JSON.parse(bytes);
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if(manifest.schemaVersion!==1||!uuid.test(manifest.storeId)||!uuid.test(manifest.snapshotId)||!/^[0-9a-f]{16}$/i.test(manifest.dataIdentity)||!Array.isArray(manifest.files))throw Error('Invalid identity');
  const expected=path.join(root,manifest.storeId,'generations',manifest.snapshotId);
  if(path.resolve(expected)!==path.resolve(generation))throw Error('Backup identity namespace differs');
  for(const name of ['conversations.db','persona.md']) {
    const entry=manifest.files.find(entry=>entry.name===name),file=path.join(generation,name);
    if(!entry||regularTree(file).size!==entry.size||hash(file)!==entry.sha256)throw Error('Memory view checksum mismatch');
  }
  const db=new DatabaseSync(path.join(generation,'conversations.db'),{readOnly:true});
  try {
    const {SumoerMemory}=await import(pathToFileURL(path.join(__dirname,'../dist-server/server/memory.js')).href);
    const hasImports=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='independent_store_imports'").get());
    const store={getState:key=>db.prepare('SELECT value FROM app_state WHERE key=?').get(key)?.value,
      independentMemoryBranches:id=>hasImports?db.prepare("SELECT source_store,original_json FROM independent_store_imports WHERE entity='memory' AND original_id=?").all(id).map(row=>({sourceStoreId:row.source_store,original:JSON.parse(row.original_json)})):[]};
    const memory=new SumoerMemory(store,'unused',{});
    const {readLedger}=await import(pathToFileURL(path.join(__dirname,'../dist-server/server/memory/evidence.js')).href);
    const memories=await memory.list(), ledger=readLedger(store);
    const versions={};for(const id of Object.keys(ledger.versions))versions[id]=await memory.history(id,ledger);
    const hasHistoricalMarker=db.prepare('PRAGMA table_info(turns)').all().some(column=>column.name==='independent_source_store');
    const timeline=hasHistoricalMarker?' WHERE independent_source_store IS NULL':'';
    const rows=db.prepare('SELECT id,session_id,role,content,segments_json,playback_json,created_at FROM turns'+timeline+' ORDER BY id DESC LIMIT 200').all().reverse();
    const turns=rows.map(row=>({id:row.id,sessionId:row.session_id,role:row.role,content:row.content,createdAt:row.created_at,...(row.segments_json?{segments:JSON.parse(row.segments_json)}:{}),...(row.playback_json?{playback:JSON.parse(row.playback_json)}:{})}));
    const syncAppliedOperationIds=db.prepare("SELECT value FROM app_state WHERE key GLOB 'memory.sync.operation.*'").all().flatMap(row=>{const value=JSON.parse(row.value);return value.status==='completed'&&value.receipt?.status==='applied'?[value.receipt.operationId]:[];});
    return {source:{storeId:manifest.storeId,dataIdentity:manifest.dataIdentity,snapshotId:manifest.snapshotId,revision:manifest.revision},syncAppliedOperationIds,memories,versions,persona:fs.readFileSync(path.join(generation,'persona.md'),'utf8'),history:{turns,total:db.prepare('SELECT count(*) AS n FROM turns'+timeline).get().n}};
  }finally{db.close();}
}
module.exports={readMemoryBackupView};
