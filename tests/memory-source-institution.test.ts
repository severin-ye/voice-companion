import {describe,it,expect} from 'vitest';
import {sourceFidelityProblem} from '../server/memory/evidence.js';
const check=(candidate:string,original:string)=>sourceFidelityProblem({kind:'fact',title:'大学',content:candidate},{
 subject:'user',world:'real',category:'stable_fact',lifecycle:'durable',evidence:[original],
 contextTurns:[{id:11,sessionId:'synthetic-school',role:'user',content:original,sourceVersion:1}],
});
describe('source-grounded institution compilation',()=>{
 it('rejects invented qualifiers with a bounded repair hint',()=>{
  expect(check('用户的大学是北方国海岬大学。','我的大学是海岬大学。')).toContain('原话完整学校名为“海岬大学”');
 });
 it('preserves the entire explicit institution name',()=>{
  expect(check('用户的大学是北方国海岬大学。','我的大学是北方国海岬大学。')).toBeUndefined();
  expect(check('用户就读于海岬大学。','我的大学是海岬大学。')).toBeUndefined();
 });
 it('does not treat an assistant assertion as a user institution source',()=>{
  expect(sourceFidelityProblem({kind:'fact',title:'大学',content:'用户的大学是北方国海岬大学。'},{subject:'user',world:'real',category:'stable_fact',lifecycle:'durable',evidence:['我的大学是海岬大学。'],contextTurns:[{id:11,sessionId:'synthetic-school',role:'assistant',content:'我的大学是海岬大学。'}]})).toBeUndefined();
 });
});
