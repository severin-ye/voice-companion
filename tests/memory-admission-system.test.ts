import {describe,it,expect} from 'vitest';
import {assessMemoryAdmission,claimHasMemoryValue,parseSourceCompilation,type SourceClaim} from '../server/memory/source-compiler.js';
import {adoptedUserContentSources,appendRecord,deriveRecord,readLedger,sourceFidelityProblem,sourcesFor,type MemoryLedger} from '../server/memory/evidence.js';
import {parseMemoryCardText} from '../server/memory/cards.js';
import type {DreamTurn} from '../server/memory/dream-evidence.js';

const semantics={subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'};
const claim=(memory:string,evidence:string[],extra:Partial<SourceClaim>={}):SourceClaim=>({memory,evidence,kind:'fact',semantics:{...semantics},...extra});
const compile=(c:SourceClaim,turns:DreamTurn[])=>parseSourceCompilation(JSON.stringify({claims:[c],dispositions:[],questions:[]}),turns);
describe('durable admission is separate from merely describing a conversation',()=>{
 it.each(['这个结果也许是捏造的，帮我检索确认后再回答。','请先核对资料再解释这个疑问。','请核实这条消息，然后解释原因。','把这个词翻译一下。','帮我计算一下这个比例。'])('rejects one-off operation: %s',q=>{
  expect(claimHasMemoryValue(claim('用户要求核实信息并回答。',[q]))).toBe(false);
 });
 it('retains the personal disclosure while rejecting the request-only projection',()=>{
  const q='我最近一直失眠，你搜索一下有什么办法。';
  expect(claimHasMemoryValue(claim('用户最近一直失眠。',[q]))).toBe(true);
  expect(claimHasMemoryValue(claim('用户要求搜索改善失眠的方法。',[q]))).toBe(false);
 });
 it.each(['我打算明年学习陶艺，你查一下课程。','我喜欢简洁回答，你搜索一下这个词。','以后不要有AI味。'])('retains meaningful intent: %s',q=>{
  expect(claimHasMemoryValue(claim(q,[q]))).toBe(true);
 });
 it.each(['用户要求记住这个具体要求。','用户要求把这段关于AI味的内容记住。','用户希望保存这段详细内容。'])('does not save an object shell: %s',memory=>{
  const c=claim(memory,['把这段记住。']);
  expect(claimHasMemoryValue(c)).toBe(false);
  expect(()=>compile(c,[{id:1,role:'user',content:c.evidence[0]}])).toThrow(/指令壳|具体内容/);
 });
 it('returns actionable retention limits instead of treating every true statement as durable',()=>{
  expect(assessMemoryAdmission(claim('用户刚才有点累。',['我刚才有点累。']))).toMatchObject({allow:false,retention:'session'});
  expect(assessMemoryAdmission(claim('用户最近一直失眠。',['我最近一直失眠。']))).toMatchObject({allow:true,retention:'active'});
  expect(assessMemoryAdmission(claim('用户打算明年学陶艺。',['我打算明年学陶艺。']))).toMatchObject({allow:true,retention:'active'});
  expect(assessMemoryAdmission(claim('用户喜欢简洁回答。',['我喜欢简洁回答。']))).toMatchObject({allow:true,retention:'durable'});
 });
 it('keeps concrete personal content when its sentence also contains a deictic save request',()=>{
  const q='我最近一直失眠，把这段记住。';
  expect(compile(claim('用户最近一直失眠。',[q]),[{id:1,role:'user',content:q}]).claims).toHaveLength(1);
 });
 it('caps compiler lifecycle by admission rather than trusting a durable model label',()=>{
  const q='我最近一直失眠。';
  expect(compile(claim('用户最近一直失眠。',[q]),[{id:1,role:'user',content:q}]).claims[0].semantics.lifecycle).toBe('active');
  const request='请先核对资料再解释这个疑问。';
  expect(compile(claim('用户要求搜索后回答。',[request]),[{id:2,role:'user',content:request}]).claims[0].semantics.lifecycle).toBe('session');
  expect(compile(claim('用户喜欢简洁回答。',['我喜欢简洁回答。'],{semantics:{...semantics,lifecycle:'session'}}),[{id:3,role:'user',content:'我喜欢简洁回答。'}]).claims[0].semantics.lifecycle).toBe('session');
 });
});
describe('adopted communication guidance retains two separately authored sources',()=>{
 const advice='以后回答先给结论，再补充必要理由。';
 const accepted='同意，以后就按这个方式回答，记住。';
 const turns:DreamTurn[]=[{id:1,role:'assistant',content:advice},{id:2,role:'user',content:accepted}];
 const c=claim('用户希望以后回答先给结论，再补充必要理由。',[accepted],{kind:'preference',semantics:{...semantics,category:'communication_preference'},contextEvidence:[{turnId:1,role:'assistant',quote:advice}]});
 it('compiles concrete adopted guidance and preserves authorship',()=>{
  const result=compile(c,turns).claims[0];
  expect(result.evidence).toEqual([accepted]);expect(result.contextEvidence).toEqual(c.contextEvidence);
  expect(claimHasMemoryValue(result)).toBe(true);
 });
 it('round trips authored adoption metadata without promoting assistant words to user evidence',()=>{
  const compiled=compile(c,turns).claims[0];
  const metadata={...compiled.semantics,evidence:compiled.evidence,sources:sourcesFor(compiled.evidence,turns),contextEvidence:compiled.contextEvidence,contextTurns:turns};
  const ledger:MemoryLedger={schemaVersion:2,records:{},versions:{},migratedIds:[]};
  appendRecord(ledger,deriveRecord('adopted',compiled.memory,'preference',metadata));
  const stored=readLedger({getState:()=>JSON.stringify(ledger)}).records.adopted;
  expect(stored.sources.map(s=>s.role)).toEqual(['user']);expect(stored.sources[0].original).toBe(accepted);
  expect(stored.metadata.contextEvidence).toEqual(c.contextEvidence);
  expect(sourceFidelityProblem({...parseMemoryCardText(stored.memory),kind:stored.kind},stored.metadata)).toBeUndefined();
 });
 it('rejects nominal preferences that are actually medical or identity assertions',()=>{
  for(const advice of ['你患有慢性胃炎。','你的年龄是二十岁。','你是一位外科医生。']){
   expect(()=>compile({...c,memory:'用户'+advice.slice(1),contextEvidence:[{turnId:1,role:'assistant',quote:advice}]},[{...turns[0],content:advice},turns[1]])).toThrow();
  }
 });
 it('does not adopt later suggestions, rejected suggestions, or unheard speech',()=>{
  expect(()=>compile(c,[turns[1],turns[0]])).toThrow();
  expect(()=>compile({...c,evidence:['不要保存这个建议。']},[turns[0],{...turns[1],content:'不要保存这个建议。'}])).toThrow();
  expect(()=>compile(c,[{...turns[0],playback:{spokenPrefix:'以后回答',interrupted:true,incomplete:true}},turns[1]])).toThrow();
 });
 it('binds the adopted object, not unrelated communication instructions',()=>{
  expect(()=>compile({...c,memory:'用户希望以后回答不要追问。'},turns)).toThrow(/内容|建议|来源/);
 });
 it('requires actual content when a user only points to a save object',()=>{
  expect(()=>compile({...c,contextEvidence:undefined},turns)).toThrow(/内容|来源/);
  const q='把这段记住。';
  expect(()=>compile(claim('用户喜欢在清晨学习。',[q]),[{id:1,role:'assistant',content:'你喜欢在清晨学习。'},{id:2,role:'user',content:q}])).toThrow(/内容|来源/);
 });
 it('fidelity cannot borrow assistant age as a real personal fact by relabelling it a preference',()=>{
  const advice='你今年二十岁。';
  const metadata={...c.semantics,evidence:[accepted],contextEvidence:[{turnId:1,role:'assistant',quote:advice}],contextTurns:[{...turns[0],content:advice},turns[1]]};
  expect(sourceFidelityProblem({...parseMemoryCardText('用户今年二十岁。'),kind:'preference'},metadata)).toBeTruthy();
 });
 it('assistant agreement alone does not prove completion or an accepted commitment',()=>{
  const evidence=['请答应以后提醒我。'];
  expect(()=>compile(claim('助手已经答应以后提醒用户。',evidence,{kind:'interaction',semantics:{...semantics,category:'plan',commitmentState:'confirmed',progress:'unknown'}}),[{id:1,role:'user',content:evidence[0]},{id:2,role:'assistant',content:'好的，我答应。'}])).toThrow();
 });
});
it('reordering identical evidence sets does not create versions, while genuine changes do',()=>{
 const a={turnId:1,role:'user' as const,quote:'我喜欢陶艺。',original:'我喜欢陶艺。',sourceVersion:1};
 const b={...a,turnId:2,quote:'我也喜欢木工。',original:'我也喜欢木工。'};
 const record=deriveRecord('a','用户喜欢陶艺和木工。','preference',{sources:[a,b]});
 const ledger:MemoryLedger={schemaVersion:2,records:{},versions:{},migratedIds:[]};
 appendRecord(ledger,record);appendRecord(ledger,{...record,sources:[b,a],metadata:{...record.metadata,sources:[b,a]}});
 expect(ledger.versions.a).toHaveLength(1);
 appendRecord(ledger,{...record,sources:[{...a,sourceVersion:2},b]});expect(ledger.versions.a).toHaveLength(2);
 appendRecord(ledger,{...record,validTo:'2027-01-01T00:00:00Z'});expect(ledger.versions.a).toHaveLength(3);
});
describe('a deictic save can bind concrete earlier user content without borrowing assistant facts',()=>{
 const content='用户长期喜欢绿色茶杯。';
 const accepted='对，记住这个偏好。';
 const turns:DreamTurn[]=[{id:1,sessionId:'same',role:'user',content:'我喜欢绿色茶杯。'},{id:2,sessionId:'same',role:'assistant',content:'这是你长期的偏好吗？'},{id:3,sessionId:'same',role:'user',content:accepted}];
 const card={...parseMemoryCardText(content),kind:'preference' as const};
 it('accepts complete user-authored content followed by its explicit confirmation',()=>{
  expect(sourceFidelityProblem(card,{evidence:[accepted],contextTurns:turns})).toBeUndefined();
  expect(adoptedUserContentSources(content,[accepted],turns)).toEqual([{turnId:1,sessionId:'same',role:'user',quote:'我喜欢绿色茶杯。',original:'我喜欢绿色茶杯。',sourceVersion:1,at:undefined}]);
 });
 it('does not borrow assistant medical guesses or unrelated, later, cross-session, or pending user text',()=>{
  for(const contextTurns of [
   [{...turns[0],role:'assistant' as const},turns[2]],
   [{...turns[0],content:'我喜欢蓝色花瓶。'},turns[1],turns[2]],
   [turns[2],turns[0]],
   [{...turns[0],sessionId:'other'},turns[1],turns[2]],
   [{...turns[0],recognition:{status:'pending' as const}},turns[1],turns[2]],
   [turns[0],{id:4,role:'user' as const,content:'我现在想说别的事情。'},turns[1],turns[2]],
  ])expect(sourceFidelityProblem(card,{evidence:[accepted],contextTurns})).toBeTruthy();
  expect(sourceFidelityProblem({...parseMemoryCardText('用户患有慢性胃炎。'),kind:'fact'},{evidence:[accepted],contextTurns:[turns[0],{...turns[1],content:'你患有慢性胃炎。'},turns[2]]})).toBeTruthy();
 });
 it('requires support for the entire assertion and preserves negation and temporary scope',()=>{
  for(const memory of ['用户喜欢绿色茶杯和陶艺。','用户不喜欢绿色茶杯。'])expect(sourceFidelityProblem({...parseMemoryCardText(memory),kind:'preference'},{evidence:[accepted],contextTurns:turns})).toBeTruthy();
  expect(sourceFidelityProblem(card,{evidence:[accepted],contextTurns:[{...turns[0],content:'我最近喜欢绿色茶杯。'},turns[1],turns[2]]})).toBeTruthy();
 });
});
