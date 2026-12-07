import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {backup, DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {ConversationStore} from '../server/store.js';

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function observe(path:string,originalColumns?:string[]) {
 const db=new DatabaseSync(path,{readOnly:true});
 try {
  const columns=originalColumns??db.prepare('PRAGMA table_info(turns)').all().map(row=>String(row.name));
  const turns=db.prepare(`SELECT ${columns.map(name=>'"'+name.replaceAll('"','""')+'"').join(',')} FROM turns ORDER BY id`).all();
  // Hash the complete owner row, including lock and owner hash; never print it.
  const owner=db.prepare("SELECT * FROM app_state WHERE key='sumoer.owner-prompt.v1'").all();
  const raw=db.prepare("SELECT value FROM app_state WHERE key='sumoer.memory-ledger.v2'").get()?.value;
  const ledger=raw?JSON.parse(String(raw)):undefined;
  return {columns,turnsHash:digest(turns),ownerHash:digest(owner),ledgerHash:digest(raw??null),
   turns:turns.length,ownerRows:owner.length,ledgerIds:Object.keys(ledger?.records??{}).length,
   ledgerVersions:Object.values(ledger?.versions??{}).reduce<number>((sum,items)=>sum+(Array.isArray(items)?items.length:0),0)};
 } finally {db.close();}
}

/** Local only: source is opened read-only; migrations run solely on a disposable online backup. */
export async function verifyGrowthUpgrade(source:string,persona:string) {
 const root=mkdtempSync(join(tmpdir(),'sumoer-growth-upgrade-'));
 const copy=join(root,'conversations.db');
 const personaBefore=digest(readFileSync(persona));
 const sourceDb=new DatabaseSync(resolve(source),{readOnly:true});
 try {
  try {await backup(sourceDb,copy);} finally {sourceDb.close();}
  const before=observe(copy);
  for(let index=0;index<2;index++){const store=new ConversationStore(copy);store.close();}
  const after=observe(copy,before.columns);
  const result={sourceBoundary:'local historical database; not current cloud acceptance',
   turns:before.turns,ledgerIds:before.ledgerIds,ledgerVersions:before.ledgerVersions,ownerRows:before.ownerRows,
   turnsEqual:before.turnsHash===after.turnsHash,ledgerEqual:before.ledgerHash===after.ledgerHash,
   ownerRowEqual:before.ownerHash===after.ownerHash,personaEqual:personaBefore===digest(readFileSync(persona)),
   openedAndReopened:true,sourceOpenedReadOnly:true};
  return result;
 } finally {rmSync(root,{recursive:true,force:true});}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const [source,persona]=process.argv.slice(2);
 if(!source||!persona)throw Error('Usage: tsx scripts/verify-growth-upgrade.ts DATABASE PERSONA');
 verifyGrowthUpgrade(source,persona).then(result=>{console.log(JSON.stringify(result));if(!result.turnsEqual||!result.ledgerEqual||!result.ownerRowEqual||!result.personaEqual)process.exitCode=1;}).catch(error=>{console.error(JSON.stringify({verificationFailed:true,errorName:error instanceof Error?error.name:'unknown',errorCode:typeof error?.code==='string'?error.code:'unknown'}));process.exitCode=1;});
}
