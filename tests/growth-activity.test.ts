import {DatabaseSync} from 'node:sqlite';
import {describe,expect,it} from 'vitest';
import {readGrowthActivity} from '../server/growth/activity.js';

function fixture(){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,created_at TEXT,recognition_json TEXT);
    CREATE TABLE memory_reconciliation_logs(id INTEGER PRIMARY KEY,created_at TEXT,decision TEXT,status TEXT,candidate_title TEXT,
    candidate_content TEXT,matched_memories_json TEXT,before_json TEXT,after_json TEXT,reason TEXT,result_memory_id TEXT,candidate_fingerprint TEXT);
    CREATE TABLE app_state(key TEXT,value TEXT);`);
  return db;
}
describe('private interaction readback',()=>{
  it('preserves logged comparisons and versions; marks an adjacent reply as context only',()=>{
    const db=fixture();
    try{
      db.exec("INSERT INTO turns VALUES (3,'one','user','今晚先看第一章','a',NULL),(4,'one','assistant','好，留到明晚继续','b',NULL)");
      const old={id:'m1',content:'先读序章',version:1},current={id:'m1',content:'先看第一章',version:2,sources:[{turnId:3,sessionId:'one',role:'user',original:'今晚先看第一章'}]};
      db.prepare('INSERT INTO memory_reconciliation_logs VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(9,'c','merge','applied','读书进度','先看第一章',JSON.stringify([old]),JSON.stringify(old),JSON.stringify(current),'同一阅读计划有新进度','m1','h');
      const item=readGrowthActivity(db,'memory').items[0];
      expect(item.compared).toEqual([expect.objectContaining({version:1,content:old.content})]);
      expect(item.after).toMatchObject({version:2,content:current.content});
      expect(item.input.map(q=>[q.speaker,q.text,q.evidence])).toEqual([['user','今晚先看第一章',true],['assistant','好，留到明晚继续',false]]);
    }finally{db.close();}
  });
  it('links a revision to the saved prior judgment among the claims actually supplied',()=>{
    const db=fixture();
    try{
      db.exec(`CREATE TABLE growth_ingestion_queue(turn_id INTEGER,user_turn_id INTEGER,session_id TEXT,status TEXT,attempts INTEGER);
        CREATE TABLE growth_records(id TEXT,body_json TEXT,idempotency_key TEXT,sequence INTEGER);
        INSERT INTO turns VALUES (1,'s','user','你今天想读什么','a',NULL),(2,'s','assistant','今天更想读散文','b',NULL);
        INSERT INTO growth_ingestion_queue VALUES(2,1,'s','done',1);`);
      const comparedClaims=[{id:'poem',content:'更喜欢诗',version:'8'},{id:'music',content:'喜欢音乐',version:'7'}];
      db.prepare('INSERT INTO app_state VALUES(?,?)').run('memory.growth.evaluation.v1.2',JSON.stringify({
        comparedClaims,assessment:{inputFingerprint:'f',decisions:[{decision:'correction',previousClaimId:'poem',reason:'明确改口'}]}}));
      db.prepare('INSERT INTO growth_records VALUES(?,?,?,?)').run('essay',JSON.stringify({kind:'correction',content:'更想读散文',supersedes:'poem'}),'2/f/0',9);
      const item=readGrowthActivity(db,'growth').items[0];
      expect(item.before).toMatchObject(comparedClaims[0]);
      expect(item.after).toMatchObject({id:'essay',content:'更想读散文'});
      expect(item.compared).toHaveLength(2);
    }finally{db.close();}
  });
  it('never invents missing originals or review reasons; no growth on older schema',()=>{
    const db=fixture();
    try{
      db.exec("INSERT INTO memory_reconciliation_logs VALUES (8,'a','add','error','测试','候选',NULL,NULL,NULL,NULL,NULL,'h')");
      const item=readGrowthActivity(db,'memory').items[0];
      expect(item.input).toEqual([]);expect(item.after).toBeNull();expect(item.comparisonKnown).toBe(false);expect(item.reason).toBe('');
      expect(readGrowthActivity(db,'growth').items).toEqual([]);
    }finally{db.close();}
  });
});
