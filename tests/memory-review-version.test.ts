import {describe,it,expect} from 'vitest';
import {appendRecord,deriveRecord} from '../server/memory/evidence.js';
const meta={subject:'user',world:'real',category:'communication_preference',lifecycle:'durable',source:'conversation',status:'current',evidenceStatus:'direct',semanticReview:{allow:true,reason:'首次核对通过'},sources:[{turnId:1,sessionId:'s',role:'user',original:'以后用中文回答。',quote:'以后用中文回答。',sourceVersion:1}]};
const ledger=()=>({schemaVersion:2 as const,records:{},versions:{},migratedIds:[]});
describe('semantic versions exclude repeated review wording',()=>{
 it('does not append a version solely for a new review explanation or derived-scope marker',()=>{
  const l:any=ledger();appendRecord(l,deriveRecord('a','用户希望用中文回答。','preference',meta));
  appendRecord(l,deriveRecord('a','用户希望用中文回答。','preference',{...meta,semanticReview:{allow:true,reason:'再次核对，逐字来源支持'},semanticScopeOrigins:{validFrom:'source-acquisition',eventId:'source-session'}}));
  expect(l.versions.a).toHaveLength(1);
 });
 it('retains substantive review, content, and validity changes as versions',()=>{
  for(const patch of [{semanticReview:{allow:false,reason:'证据不支持'}},{validFrom:'2026-10-01T00:00:00Z'},{world:'fictional'}]){
   const l:any=ledger();appendRecord(l,deriveRecord('a','用户希望用中文回答。','preference',meta));appendRecord(l,deriveRecord('a','用户希望用中文回答。','preference',{...meta,...patch}));expect(l.versions.a).toHaveLength(2);
  }
 });
});
