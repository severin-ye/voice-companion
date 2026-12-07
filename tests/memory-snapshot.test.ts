import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { SumoerMemory } from '../server/memory.js';
import { appendRecord, deriveRecord, readLedger } from '../server/memory/evidence.js';
import { ConversationStore } from '../server/store.js';
import { MemorySnapshotService, backupSqliteDatabase } from '../server/memory-snapshot.js';
import {OwnerPromptStore} from '../server/owner-prompt.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'sumoer-snapshot-test-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = new ConversationStore(join(dir, 'conversations.db'));
  cleanups.push(async () => store.close());
  await writeFile(join(dir, 'persona.md'), '原始人设\n');
  const paths = ['custom-vectors.db', 'custom-vectors_entities.db', 'custom-history.db'];
  for (const file of paths) { const db = new DatabaseSync(join(dir,file)); db.exec("CREATE TABLE records(id TEXT, body TEXT); INSERT INTO records VALUES ('old-version','原始记录');"); db.close(); }
  const tempRoot = join(dir, 'temporary'); await mkdir(tempRoot);
  const options = { store, dataDir: dir, personaPath: join(dir, 'persona.md'), storeId: 'test-store', dataIdentity: 'test-data', appVersion:'1.0.0', env:{ SUMOER_MEM0_VECTORS:join(dir,paths[0]), SUMOER_MEM0_HISTORY:join(dir,paths[2]) }, withSnapshotBarrier: async <T>(fn:()=>Promise<T>)=>fn(), tempRoot };
  return { dir, store, options, tempRoot };
}
describe('complete memory snapshot', () => {
  it('includes shared prompt overrides and their recovery history in complete copies',async()=>{
    const f=await fixture(),key='sumoer.prompt-settings.v1',value=JSON.stringify({schemaVersion:1,revision:'test',entries:{reply:{text:'保存的提示词',history:[{text:'旧版提示词'}]}}});
    f.store.setState(key,value);
    const result=await new MemorySnapshotService(f.options).create();cleanups.push(result.dispose);
    const db=new DatabaseSync(join(result.directory,'conversations.db'),{readOnly:true});try{expect(db.prepare('SELECT value FROM app_state WHERE key=?').get(key)?.value).toBe(value);}finally{db.close();}
  });
  it('exports durable consolidation coverage and triggers a fresh complete copy on progress-only changes',async()=>{
    const f=await fixture(),before=f.store.memoryBackupRevision(),key='sumoer.memory-consolidation.v1',value=JSON.stringify({schemaVersion:1,generation:{id:'fixed-generation',members:[{id:'old',outcome:'held'}]},cache:{},groupCache:{}});
    f.store.setState(key,value);expect(f.store.memoryBackupRevision()).not.toBe(before);
    const result=await new MemorySnapshotService(f.options).create();cleanups.push(result.dispose);
    const db=new DatabaseSync(join(result.directory,'conversations.db'),{readOnly:true});try{expect(db.prepare('SELECT value FROM app_state WHERE key=?').get(key)?.value).toBe(value);}finally{db.close();}
  });
  it('exports list dates and advances backup revision without exporting connection secrets',async()=>{
    const f=await fixture(), before=f.store.memoryBackupRevision();
    const key='memory.list-dates.v1', dates=JSON.stringify({old:{createdAt:'2026-10-01T00:00:00Z',updatedAt:'2026-10-03T00:00:00Z',version:2}});
    f.store.setState(key,dates);expect(f.store.memoryBackupRevision()).not.toBe(before);
    f.store.setState('auth.token','PRIVATE-CONNECTION-SECRET');
    const result=await new MemorySnapshotService(f.options).create();cleanups.push(result.dispose);
    const db=new DatabaseSync(join(result.directory,'conversations.db'),{readOnly:true});
    try{expect(db.prepare('SELECT value FROM app_state WHERE key=?').get(key)?.value).toBe(dates);expect(db.prepare("SELECT value FROM app_state WHERE key='auth.token'").get()).toBeUndefined();}finally{db.close();}
  });
  it('backs up owner text, lock and hash without the private owner credential, and advances revision',async()=>{
    const f=await fixture();const before=f.store.memoryBackupRevision();const owner=new OwnerPromptStore(f.store);const key='PRIVATE-OWNER-KEY-'.repeat(3);owner.configureOwner(key);owner.lock({expectedRevision:owner.read().revision,ownerKey:key});expect(f.store.memoryBackupRevision()).not.toBe(before);
    const result=await new MemorySnapshotService(f.options).create();cleanups.push(result.dispose);const db=new DatabaseSync(join(result.directory,'conversations.db'),{readOnly:true});try{const raw=String(db.prepare("SELECT value FROM app_state WHERE key='sumoer.owner-prompt.v1'").get()?.value);expect(JSON.parse(raw).locked).toBe(true);expect(raw).not.toContain(key);const restored=new OwnerPromptStore({getState:()=>raw,setState:()=>{throw Error('read-only')}});expect(restored.read()).toEqual(owner.read());}finally{db.close();}
  });
  it('never publishes corrupt backend SQLite as a complete recoverable snapshot',async()=> {
    const f=await fixture();
    const service=new MemorySnapshotService({...f.options,backup:async(source:string,target:string,signal?:AbortSignal)=> {
      if(source.endsWith('custom-vectors.db')) await writeFile(target,'not a recoverable SQLite database');
      else await backupSqliteDatabase(source,target,signal);
    }});
    await expect(service.create()).rejects.toThrow();
    expect(await readdir(f.tempRoot)).toEqual([]);
  });
  it('renders saved ledger and revision history without model credentials or network', async () => {
    const f=await fixture(); const ledger=readLedger(f.store);
    const record=deriveRecord('offline','标题：原始偏好\n内容：用户喜欢慢慢聊天','preference',{},undefined);
    appendRecord(ledger,record);
    appendRecord(ledger,{...ledger.records.offline,memory:'标题：更新偏好\n内容：用户喜欢安静地慢慢聊天'});
    appendRecord(ledger,deriveRecord('withdrawn','标题：撤回内容\n内容：旧的错误信息','fact',{status:'retracted'},undefined));
    f.store.setState('sumoer.memory-ledger.v2',JSON.stringify(ledger));
    const memory=new SumoerMemory(f.store,join(f.dir,'unused-seed'),{});
    expect(memory.available).toBe(false);
    const cards=await memory.list(); expect(cards.map(card=>card.id)).toEqual(['offline']);
    expect(cards[0].memory).toContain('安静');
    expect(cards[0].record?.evidenceStatus).toBe('legacy');
    expect((await memory.history('offline')).map(revision=>revision.action)).toEqual(['create','update']);
  });

  it('preserves raw text, provenance, versions, migrated IDs and withdrawn evidence while removing secrets without mutating source', async () => {
    const f = await fixture();
    const ledger = JSON.stringify({ records:{ a:{ id:'a', sources:[{ text:'原话' }], versions:[{ version:1 }], withdrawnEvidence:['old'] } }, migratedIds:['legacy-id'] });
    f.store.appendTurn('s','user','完整原话，不能只导出摘要');
    f.store.setState('sumoer.memory-ledger.v2',ledger);
    f.store.setState('memory.pending.test','pending mutation');
    f.store.setState('phone.devices.v1','SECRET-PHONE-KEY');
    f.store.setState('lan.active.sessions.v1','SECRET-SESSION');
    f.store.setState('auth.token','SECRET-AUTH');
    const service = new MemorySnapshotService(f.options);
    const result = await service.create(); cleanups.push(result.dispose);
    expect(result.manifest.files.map(x=>x.name)).toEqual(['conversations.db','mem0-vectors.db','mem0-vectors_entities.db','mem0-history.db','persona.md']);
    const db = new DatabaseSync(join(result.directory,'conversations.db'), {readOnly:true});
    try {
      expect(db.prepare('SELECT content FROM turns').get()?.content).toBe('完整原话，不能只导出摘要');
      expect(db.prepare("SELECT value FROM app_state WHERE key='sumoer.memory-ledger.v2'").get()?.value).toBe(ledger);
      expect(db.prepare('SELECT key FROM app_state').all().map(x=>x.key).sort()).toEqual(['memory.pending.test','sumoer.memory-ledger.v2']);
    } finally { db.close(); }
    expect(f.store.getState('phone.devices.v1')).toBe('SECRET-PHONE-KEY');
    const bytes = gunzipSync(await readFile(result.path)); const length=bytes.readUInt32BE(0);
    expect(JSON.parse(bytes.subarray(4,4+length).toString())).toEqual(result.manifest);
    expect(bytes.length).toBe(4+length+result.manifest.files.reduce((sum,x)=>sum+x.size,0));
    let offset=4+length;
    for(const file of result.manifest.files) {
      const body=bytes.subarray(offset,offset+file.size); offset+=file.size;
      expect(createHash('sha256').update(body).digest('hex')).toBe(file.sha256);
      if(file.name.startsWith('mem0-')) {
        const backend=new DatabaseSync(join(result.directory,file.name),{readOnly:true});
        try { expect(backend.prepare('SELECT body FROM records').get()?.body).toBe('原始记录'); }
        finally { backend.close(); }
      }
    }
    expect(bytes.includes(Buffer.from('SECRET-'))).toBe(false);
    expect(JSON.stringify(result.manifest)).not.toContain(f.dir);
  });
  it('persists semantic revision but ignores diagnostic state, playback and latency', async () => {
    const f=await fixture(); const service=new MemorySnapshotService(f.options); const start=await service.revision();
    f.store.setState('diagnostics.last','1'); f.store.saveTurnLatency({responseId:'r',sessionId:'s',channel:'voice',webSearchUsed:false});
    expect(await service.revision()).toEqual(start);
    f.store.appendTurn('s','user','new'); expect((await service.revision()).revision).not.toBe(start.revision);
    const reopened=new ConversationStore(join(f.dir,'conversations.db'));
    try { expect(reopened.memoryBackupRevision()).toBe(f.store.memoryBackupRevision()); } finally { reopened.close(); }
    const current=await service.revision(); const db=new DatabaseSync(join(f.dir,'conversations.db'));
    db.prepare('UPDATE turns SET playback_json=?').run('{"incomplete":true}'); db.close();
    expect(await service.revision()).toEqual(current);
    await writeFile(join(f.dir,'persona.md'),'新的人设'); expect((await service.revision()).revision).not.toBe(current.revision);
  });
  it('retries concurrent semantic mutation and fails safely after three unstable attempts', async () => {
    const f=await fixture(); let count=0;
    const service=new MemorySnapshotService({...f.options, backup:async (...args:Parameters<typeof backupSqliteDatabase>)=> { await backupSqliteDatabase(...args); if(args[0].endsWith('conversations.db')) f.store.setState('memory.concurrent',String(++count)); }});
    await expect(service.create()).rejects.toThrow(/changed|变化/); expect(count).toBe(3); expect(await readdir(f.tempRoot)).toEqual([]);
  });
  it('rejects parallel creation and aborts with scoped cleanup', async () => {
    const f=await fixture(); let release!:()=>void; const held=new Promise<void>(resolve=>{release=resolve;});
    const controller=new AbortController(); const service=new MemorySnapshotService({...f.options,backup:async(...args:Parameters<typeof backupSqliteDatabase>)=>{await held; await backupSqliteDatabase(...args);}});
    const first=service.create(controller.signal); await expect(service.create()).rejects.toThrow(/busy/);
    controller.abort(); release(); await expect(first).rejects.toThrow(); expect(await readdir(f.tempRoot)).toEqual([]);
  });
  it('explicitly marks all optional backend files absent only for a provably empty account',async()=> {
    const f=await fixture();
    for(const file of ['custom-vectors.db','custom-vectors_entities.db','custom-history.db']) await rm(join(f.dir,file));
    const result=await new MemorySnapshotService(f.options).create(); cleanups.push(result.dispose);
    expect(result.manifest.absentOptionalFiles).toEqual(['mem0-vectors.db','mem0-vectors_entities.db','mem0-history.db']);
    expect(result.manifest.files.map(file=>file.name)).toEqual(['conversations.db','persona.md']);
    await result.dispose();
    f.store.setState('sumoer.memory-ledger.v2',JSON.stringify({schemaVersion:2,records:{},versions:{gone:[{status:'retracted'}]},migratedIds:[]}));
    await expect(new MemorySnapshotService(f.options).create()).rejects.toThrow(/incomplete/);
  });
  it('abandons a cancelled queued barrier immediately and never recreates cleaned files later',async()=> {
    const f=await fixture(); let queued!:()=>Promise<unknown>;
    const service=new MemorySnapshotService({...f.options,withSnapshotBarrier:<T>(action:()=>Promise<T>)=>new Promise<T>((resolve,reject)=>{queued=()=>action().then(resolve,reject);})});
    const controller=new AbortController(); const creating=service.create(controller.signal);
    for(let i=0;i<100&&!queued;i++) await new Promise(resolve=>setTimeout(resolve,1));
    expect(queued).toBeDefined(); controller.abort();
    await expect(creating).rejects.toThrow(); expect(await readdir(f.tempRoot)).toEqual([]);
    await queued(); expect(await readdir(f.tempRoot)).toEqual([]);
  });
  it('successfully retries one concurrent mutation and exports the new raw turn',async()=> {
    const f=await fixture(); let count=0;
    const service=new MemorySnapshotService({...f.options,backup:async (...args:Parameters<typeof backupSqliteDatabase>)=> {
      await backupSqliteDatabase(...args); if(args[0].endsWith('conversations.db')&&count++===0) f.store.appendTurn('s','user','changed during online backup');
    }});
    const result=await service.create(); cleanups.push(result.dispose); expect(count).toBe(2);
    const db=new DatabaseSync(join(result.directory,'conversations.db'),{readOnly:true});
    try { expect(db.prepare('SELECT content FROM turns').get()?.content).toBe('changed during online backup'); }
    finally { db.close(); }
  });
  it('rejects partially missing vector/history companions',async()=> {
    const f=await fixture(); await rm(join(f.dir,'custom-vectors_entities.db'));
    await expect(new MemorySnapshotService(f.options).create()).rejects.toThrow(/incomplete|缺失/);
    expect(await readdir(f.tempRoot)).toEqual([]);
  });
});
