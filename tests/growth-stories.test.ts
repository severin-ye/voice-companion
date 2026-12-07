import {DatabaseSync} from 'node:sqlite';
import {describe,it,expect} from 'vitest';
import {readGrowthStories} from '../server/growth/stories.js';

describe('growth stories evidence',()=>{
  it('shows only responses explicitly linked to the saved judgment',()=>{
    const db=new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,created_at TEXT,recognition_json TEXT,playback_json TEXT);
        CREATE TABLE app_state(key TEXT,value TEXT);
        CREATE TABLE growth_ingestion_queue(turn_id INTEGER,user_turn_id INTEGER,session_id TEXT,status TEXT,attempts INTEGER);
        CREATE TABLE growth_records(id TEXT,body_json TEXT,idempotency_key TEXT,sequence INTEGER);
        CREATE TABLE growth_response_usage(turn_id INTEGER,claim_id TEXT,source_token TEXT);
        INSERT INTO turns VALUES(1,'s','user','你选什么颜色','a',NULL,NULL),(2,'s','assistant','我喜欢绿','b',NULL,NULL),(3,'s','assistant','还是绿','c',NULL,NULL),(4,'s','assistant','绿也好','d',NULL,NULL);
        INSERT INTO growth_ingestion_queue VALUES(2,1,'s','completed',1);
        INSERT INTO growth_response_usage VALUES(3,'g','token');`);
      db.prepare('INSERT INTO growth_records VALUES(?,?,?,?)').run('g',JSON.stringify({content:'我喜欢绿',kind:'direct'}),'2/f/0',1);
      db.prepare('INSERT INTO app_state VALUES(?,?)').run('memory.growth.evaluation.v1.2',JSON.stringify({assessment:{inputFingerprint:'f',decisions:[]}}));
      const item=readGrowthStories(db,'growth').items[0];
      const later=item.steps.filter(step=>step.title==='后来的一次回应');
      expect(later).toHaveLength(1);
      expect(later[0].quotes[0].turnId).toBe('3');
      expect(later[0].detail).toContain('实际提供');
    } finally {db.close();}
  });
  it('preserves old receipts without inventing later behavior or causes',()=>{
    const db=new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,created_at TEXT,recognition_json TEXT,playback_json TEXT);
        CREATE TABLE memory_reconciliation_logs(id INTEGER,created_at TEXT,decision TEXT,status TEXT,candidate_title TEXT,candidate_content TEXT,matched_memories_json TEXT,before_json TEXT,after_json TEXT,reason TEXT,result_memory_id TEXT,candidate_fingerprint TEXT);
        CREATE TABLE app_state(key TEXT,value TEXT); INSERT INTO turns VALUES(1,'s','user','下次少放糖','a',NULL,NULL),(2,'s','assistant','好，少放些','b',NULL,NULL);`);
      const after={id:'m',content:'下次少放糖',version:1,sources:[{turnId:1,sessionId:'s',role:'user',original:'下次少放糖'}]};
      db.prepare('INSERT INTO memory_reconciliation_logs VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(1,'c','add','applied','用糖','下次少放糖','[]',null,JSON.stringify(after),'来自明确请求','m','f');
      db.prepare('INSERT INTO memory_reconciliation_logs VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(2,'d','add','applied','旧导入','缺少引用','[]',null,JSON.stringify({id:'missing',content:'缺少引用'}),'旧回执','missing','h');
      const result=readGrowthStories(db);
      expect(result.kind).toBe('memory');
      expect(result.items[0].title).toBe('下次少放糖');
      expect(result.items[0].steps).toHaveLength(2);
      expect(result.items[0].limits.join('')).toContain('未记录后续回答');
      expect(result.items[0].steps[1].quotes[0].evidence).toBe(false);
    } finally {db.close();}
  });
});
