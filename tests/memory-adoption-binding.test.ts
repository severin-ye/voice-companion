import {describe,expect,it} from 'vitest';
import {parseSourceCompilation,type SourceClaim} from '../server/memory/source-compiler.js';
import {sourceFidelityProblem} from '../server/memory/evidence.js';
import {parseMemoryCardText} from '../server/memory/cards.js';
import type {DreamTurn} from '../server/memory/dream-evidence.js';

const advice='回答先给结论，再给必要的理由。';
const adoption='就按这个。';
const claim=(overrides:Partial<SourceClaim>={}):SourceClaim=>({memory:advice,kind:'preference',evidence:[adoption],
 semantics:{subject:'user',world:'real',category:'communication_preference',priority:'P2',lifecycle:'durable'},
 contextEvidence:[{turnId:1,role:'assistant',quote:advice}],...overrides});
const assistant=(id:number,content=advice,sessionId:string|undefined='s'):DreamTurn=>({id,sessionId,role:'assistant',content});
const user=(id:number,content=adoption,sessionId:string|undefined='s'):DreamTurn=>({id,sessionId,role:'user',content});
const compile=(c:SourceClaim,turns:DreamTurn[])=>parseSourceCompilation(JSON.stringify({claims:[c],dispositions:[],questions:[]}),turns);
const fidelity=(c:SourceClaim,turns:DreamTurn[])=>sourceFidelityProblem({...parseMemoryCardText(c.memory),kind:c.kind},
 {...c.semantics,evidence:c.evidence,contextEvidence:c.contextEvidence,contextTurns:turns});
const rejects=(c:SourceClaim,turns:DreamTurn[])=>{
 expect(()=>compile(c,turns)).toThrow(/采纳|来源|引文/);
 expect(fidelity(c,turns)).toBeTruthy();
};

describe('assistant content is bound to its actual local adoption object',()=>{
 it('keeps a nearest same-session expression suggestion with distinct authorship',()=>{
  const c=claim(),turns=[assistant(1),user(2)];
  const parsed=compile(c,turns).claims[0];
  expect(parsed.evidence).toEqual([adoption]);expect(parsed.contextEvidence).toEqual(c.contextEvidence);
  expect(fidelity(c,turns)).toBeUndefined();
 });
 it('keeps nearest fictional story adoption',()=>{
  const story='故事角色来自海边小城。',accept='就按这个设定记住。';
  const c=claim({memory:story,kind:'fact',evidence:[accept],semantics:{subject:'story_character',world:'fictional',category:'story',priority:'P2',lifecycle:'durable'},
   contextEvidence:[{turnId:1,role:'assistant',quote:story}]});
  const turns=[assistant(1,story),user(2,accept)];
  expect(compile(c,turns).claims).toHaveLength(1);expect(fidelity(c,turns)).toBeUndefined();
 });
 it('supports legacy local source windows with one known session without rewriting provenance',()=>{
  const turns=[{...assistant(1),sessionId:undefined},user(2)],before=structuredClone(turns);
  expect(compile(claim(),turns).claims).toHaveLength(1);expect(fidelity(claim(),turns)).toBeUndefined();
  expect(turns).toEqual(before);
 });
 it('cannot infer a missing assistant session inside a mixed-session window',()=>{
  rejects(claim(),[{...assistant(1),sessionId:undefined},user(2),user(3,'另一会话。','other')]);
 });
 it('cannot borrow an adoption from another session',()=>rejects(claim(),[assistant(1,advice,'old'),user(2,adoption,'new')]));
 it('cannot borrow old advice after a different dinner object in the same session',()=>{
  rejects(claim(),[assistant(1),user(2,'今天吃什么？'),assistant(3,'建议吃清汤面。'),user(4)]);
 });
 it('cannot borrow an older assistant object across unrelated user speech',()=>{
  rejects(claim(),[assistant(1),user(2,'我喜欢绿色茶杯。'),user(3)]);
 });
 it('checks the full original adoption rather than a positive substring of its negation',()=>{
  rejects(claim({evidence:['记住这个。']}),[assistant(1),user(2,'不要记住这个。')]);
 });
 it('does not use recognition-pending agreement',()=>rejects(claim(),[assistant(1),{...user(2),recognition:{id:'pending',status:'pending'}}]));
 it('rejects a source timestamp after its apparent adoption even if the array is reversed',()=>{
  rejects(claim(),[{...assistant(1),createdAt:'2026-10-31T12:00:00Z'},{...user(2),createdAt:'2026-10-31T11:00:00Z'}]);
 });
 it('accepts an explicit verbatim quoted earlier object in the same session',()=>{
  const accept='请记住“'+advice+'”。';
  const c=claim({evidence:[accept]}),turns=[assistant(1),user(2,'今天吃什么？'),assistant(3,'建议吃清汤面。'),user(4,accept)];
  expect(compile(c,turns).claims).toHaveLength(1);expect(fidelity(c,turns)).toBeUndefined();
 });
 it('does not guess that an ambiguous named older topic is the adopted object',()=>{
  const accept='记住之前那个表达建议。';
  rejects(claim({evidence:[accept]}),[assistant(1),user(2,'今天吃什么？'),assistant(3,'建议吃清汤面。'),user(4,accept)]);
 });
 it('does not treat a rejected quote as explicit adoption of the old object',()=>{
  const accept='我不喜欢“'+advice+'”，记住这个。';
  rejects(claim({evidence:[accept]}),[assistant(1),user(2,'今天吃什么？'),assistant(3,'建议吃清汤面。'),user(4,accept)]);
 });
 it.each(['我不喜欢这个建议，记住。','这个建议我不接受，记住。','我不喜欢“'+advice+'”，记住这个。'])('does not turn rejection of the nearest suggestion into adoption: %s',accept=>{
  rejects(claim({evidence:[accept]}),[assistant(1),user(2,accept)]);
 });
 it('does not confuse reused assistant turn IDs in different sessions',()=>{
  rejects(claim(),[assistant(1,advice,'old'),assistant(1,advice,'s'),user(2)]);
 });
 it('retains the heard-prefix constraint at both parser and runtime fidelity boundaries',()=>{
  const turns=[{...assistant(1),playback:{spokenPrefix:'回答先给结论',interrupted:true,incomplete:true}},user(2)];
  rejects(claim(),turns);
 });
 it.each(['记住。','保存。','是的。','对，记住。'])('cannot certify an arbitrary factual payload with bare adoption: %s',accept=>{
  const c=claim({memory:'用户喜欢绿色茶杯。',kind:'fact',evidence:[accept],contextEvidence:undefined,
   semantics:{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'}});
  rejects(c,[user(1,accept)]);
 });
 it('still binds a bare save to the actual preceding user statement and clarification',()=>{
  const accept='记住。',c=claim({memory:'用户喜欢绿色茶杯。',kind:'preference',evidence:[accept],contextEvidence:undefined,
   semantics:{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'}});
  const turns=[user(1,'我喜欢绿色茶杯。'),assistant(2,'这是你的长期偏好吗？'),user(3,accept)];
  expect(compile(c,turns).claims).toHaveLength(1);expect(fidelity(c,turns)).toBeUndefined();
 });
 it('does not strip negation from a save of an earlier user statement',()=>{
  const c=claim({memory:'用户喜欢绿色茶杯。',kind:'preference',evidence:['记住。'],contextEvidence:undefined,
   semantics:{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'}});
  rejects(c,[user(1,'我喜欢绿色茶杯。'),assistant(2,'这是你的长期偏好吗？'),user(3,'不要记住。')]);
 });
});
