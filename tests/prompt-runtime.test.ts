import { afterEach, describe, expect, it } from 'vitest';
import { PROMPT_DEFINITIONS } from '../shared/prompt-catalog.js';
import { promptText, renderPromptTemplate, setPromptOverrideReader } from '../shared/prompt-runtime.js';
import { buildSystemContext } from '../shared/persona.js';
import { buildAgentInstructions, runAgentConversation } from '../server/agent/conversation.js';
let restore = () => {};
afterEach(() => restore());
describe('prompt runtime', () => {
 it('replaces once as text and leaves unknown placeholders visible', () => {
  expect(renderPromptTemplate('{{value}} {{missing}}', { value: '{{missing}} $& <script>' })).toBe('{{missing}} $& <script> {{missing}}');
 });
 it('defaults and restoration preserve the catalog text', () => {
  for (const definition of PROMPT_DEFINITIONS) expect(promptText(definition.id)).toBe(definition.defaultText);
  restore = setPromptOverrideReader(id => id === 'agent.instructions.base' ? '实时覆盖' : undefined);
  expect(buildAgentInstructions(false)).toContain('实时覆盖');
  restore();
  expect(buildAgentInstructions(false)).toContain('只执行最后一条用户消息');
 });
 it('reads system context overrides on every construction', () => {
  let text = '第一次';
  restore = setPromptOverrideReader(id => id === 'system.age-boundary' ? text : undefined);
  expect(buildSystemContext({persona:'原人设',sleepMode:false})).toContain('第一次');
  text = '第二次';
  expect(buildSystemContext({persona:'原人设',sleepMode:false})).toContain('第二次');
 });
 it('sends the live override to an actual Agent model request', async () => {
  restore = setPromptOverrideReader(id => id === 'agent.instructions.base' ? '真实请求覆盖' : undefined);
  const requests:string[]=[];
  await runAgentConversation({requested:'deepseek',system:'人设',user:'你好',webSearch:false,env:{},agent:{greeting:true}}, 'deepseek', async messages => {
    requests.push(messages.map(m=>m.content).join('\n')); return {content:'你好'};
  });
  expect(requests[0]).toContain('真实请求覆盖');
 });
});


import { createHash } from 'node:crypto';
import { ConversationStore } from '../server/store.js';
import { SumoerMemory } from '../server/memory.js';
import { SOURCE_COMPILATION_SYSTEM, SOURCE_VERIFICATION_SYSTEM } from '../server/memory/source-compiler.js';
import { CONSOLIDATION_GROUPING_SYSTEM, CONSOLIDATION_GROUPING_REVIEW_SYSTEM } from '../server/memory/consolidation-evidence.js';
import { buildLocalClockContext } from '../shared/local-clock.js';
import { createCapabilities } from '../server/agent/capabilities.js';
import { reviewVoiceRecognition } from '../server/asr-evidence.js';
const stores: ConversationStore[] = [];
afterEach(() => stores.splice(0).forEach(store => store.close()));
function memoryFixture(sourceCompilation = true) {
 const store = new ConversationStore(':memory:'); stores.push(store);
 store.appendTurn('test', 'user', '我喜欢喝红茶。');
 const requests: Array<{system: string; usageStage?: string}> = [];
 const service = new SumoerMemory(store, 'unused', {}, { memory: { getAll: async () => ({results: []}), search: async () => ({results: []}) } as any, sourceCompilation,
  completeChat: async input => { requests.push(input); return {provider:'deepseek', text: input.usageStage === 'memory.extract' ? '[]' : '{"claims":[],"dispositions":[],"questions":[]}'}; },
 });
 return {store,service,requests};
}
it('source requests expand the CURRENT compilation dependency in verification and keep compatibility defaults static', async () => {
 const t=memoryFixture();
 restore=setPromptOverrideReader(id=>id==='memory.age-scope'?'范围覆盖':id==='memory.source-compilation'?'编译覆盖 {{AGE_SCOPE_RULE}}':undefined);
 await t.service.planSourceRepair({ids:[],sessionIds:['test']});
 expect(t.requests[0].system).toBe('编译覆盖 范围覆盖');
 expect(t.requests[1].system).toContain('编译覆盖 范围覆盖');
 expect(SOURCE_COMPILATION_SYSTEM).toContain('你是原话驱动的记忆编译器');
 expect(SOURCE_VERIFICATION_SYSTEM).toContain(SOURCE_COMPILATION_SYSTEM);
});
it('unmodified combined prompts equal the prior compatibility exports byte for byte', async () => {
 const t=memoryFixture();
 await t.service.planSourceRepair({ids:[],sessionIds:['test']});
 expect(t.requests.map(r=>r.system)).toEqual([SOURCE_COMPILATION_SYSTEM,SOURCE_VERIFICATION_SYSTEM]);
 expect(promptText('memory.grouping',{GROUPING_CONTRACT:promptText('memory.grouping-contract')})).toBe(CONSOLIDATION_GROUPING_SYSTEM);
 expect(promptText('memory.grouping-review',{GROUPING_CONTRACT:promptText('memory.grouping-contract')})).toBe(CONSOLIDATION_GROUPING_REVIEW_SYSTEM);
});
it('changes to any prompt invalidate an unapplied source plan without changing original turns or memory',async()=>{
 const t=memoryFixture();const plan=await t.service.planSourceRepair({ids:[],sessionIds:['test']});
 const original=t.store.listSessionTurns('test');const ledger=t.store.getState('sumoer.memory-ledger.v1');
 restore=setPromptOverrideReader(id=>id==='memory.grouping-contract'?'新分组规则':undefined);
 await expect(t.service.applySourceRepair(plan.id)).rejects.toThrow('提示词');
 expect(t.store.listSessionTurns('test')).toEqual(original);expect(t.store.getState('sumoer.memory-ledger.v1')).toBe(ledger);
});
it('compatibility extraction mode also reads the current override at the model boundary',async()=>{
 const t=memoryFixture(false);
 restore=setPromptOverrideReader(id=>id==='memory.extraction'?'旧模式覆盖':undefined);
 await (t.service as any).extractMemoryCandidates([{role:'user',content:'我喜欢喝红茶。'}],'测试输入');
 expect(t.requests[0].system).toBe('旧模式覆盖');
});
it('tool descriptions and ASR review read saved text at execution time',async()=>{
 restore=setPromptOverrideReader(id=>id==='agent.capabilities.01'?'搜索说明覆盖':id==='asr.risk'?'风险审核覆盖':undefined);
 const capabilities=createCapabilities({env:{DEEPSEEK_API_KEY:'synthetic-test-only'},capabilities:{},webSearch:true,sources:[],onSearch:()=>{},onPage:()=>{}});
 expect(capabilities[0].description).toBe('搜索说明覆盖');
 let system='';
 await reviewVoiceRecognition({rawText:'今天很好',pcm:Buffer.from([1,2]),sessionId:'s',hints:{},analyze:async text=>{system=text;return '{"spans":[]}';},recognize:async()=>''});
 expect(system).toBe('风险审核覆盖');
});
it('18.0.4 host-scoped clock default is stable and an override reaches the next clock context',()=>{
 const now=new Date('2026-10-31T03:04:05Z');
 expect(createHash('sha256').update(buildLocalClockContext(now,'Asia/Shanghai')).digest('hex')).toBe('9e7a36307a222f3b2c9749cba6ac02a1b15f42f5b1c78f91a9c11ee5fae1b5ee');
 restore=setPromptOverrideReader(id=>id==='clock.context.usage'?'时钟覆盖':undefined);
 expect(buildLocalClockContext(now,'Asia/Shanghai')).toContain('时钟覆盖');
});

it('keeps the public main-system prompts stable in daily, sleep and on-demand branches',()=>{
 const cases: Array<[Parameters<typeof buildSystemContext>[0],string]> = [
  [{persona:'原人设',sleepMode:false},'c150c5f2466ebdd2408fc57004c213f7498817eb5ce5c65cb338ccab97be8a8f'],
  [{persona:'原人设',sleepMode:true,ownerPrompt:'测试独立配置',facts:['原话事实'],preferences:['测试偏好'],interactions:['测试计划'],standing:{personality:'测试人格',relationship:'测试关系'}},'a54ae0e9b87e136ee8b5359bf8bb03863dcf15132e4a77fa7c9a1d3289ea1bc0'],
  [{persona:'原人设',sleepMode:false,memoryQueryMode:'on-demand'},'a124a8a7478511e522efa7de5097d889341063bcc31771822b5009097e786234'],
 ];
 for(const [input,hash] of cases){const system=buildSystemContext(input);expect(system).toContain(promptText('system.role-perspective'));expect(createHash('sha256').update(system.slice(promptText('system.role-perspective').length+1)).digest('hex')).toBe(hash);}
});
it('both default standing templates are dynamic while explicit stored standing stays authoritative',()=>{
 restore=setPromptOverrideReader(id=>id==='system.persona.01'?'默认人格覆盖':id==='system.persona.02'?'默认关系覆盖':undefined);
 expect(buildSystemContext({persona:'人设',sleepMode:false})).toContain('默认人格覆盖');
 expect(buildSystemContext({persona:'人设',sleepMode:false})).toContain('默认关系覆盖');
 expect(buildSystemContext({persona:'人设',sleepMode:false,standing:{personality:'原已审核人格',relationship:'原已审核关系'}})).toContain('原已审核人格');
 expect(buildSystemContext({persona:'人设',sleepMode:false,standing:{personality:'原已审核人格',relationship:'原已审核关系'}})).not.toContain('默认人格覆盖');
});
