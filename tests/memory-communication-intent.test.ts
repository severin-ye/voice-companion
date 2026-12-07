import {describe,it,expect} from 'vitest';
import {assessMemoryAdmission,communicationGuidance} from '../server/memory/admission.js';
import {evidenceGuard} from '../server/memory/evidence.js';
const semantics={subject:'user',world:'real',category:'communication_preference',lifecycle:'durable'};
describe('communication intent from actual directives rather than punctuation',()=>{
 it('recognizes spaced AI wording without changing original sources',()=>expect(communicationGuidance('希望降低AI 味，避免长句堆叠。')).toBe(true));
 it('distinguishes an incidental time/刚才 from an actual prerequisite',()=>{
  const guard=(q:string,content:string)=>evidenceGuard({kind:'preference',title:'交流要求',content},{...semantics,evidence:[q],contextTurns:[{id:1,sessionId:'s',role:'user',content:q}]});
  expect(guard('现在才六点，你以后说话要有道理，知道吗？','用户希望以后回答有道理。')).toBe(true);
  expect(guard('我刚才说过以后讲故事要讲完。','用户希望以后讲故事要讲完。')).toBe(true);
  expect(guard('等我睡着才结束讲故事。','用户喜欢听故事。')).toBe(false);
  expect(guard('只有睡前才讲长故事。','用户喜欢听长故事。')).toBe(false);
 });
 it('keeps an explicit language directive with a rhetorical question',()=>{
  const q='你和我说话不能说英语，你知道吗？',memory='用户要求助手与自己交流时不能说英语。';
  expect(assessMemoryAdmission({memory,evidence:[q],kind:'preference',semantics})).toMatchObject({allow:true,retention:'durable'});
  expect(evidenceGuard({kind:'preference',title:'交流语言',content:memory},{...semantics,evidence:[q],contextTurns:[{id:1,sessionId:'s',role:'user',content:q}]})).toBe(true);
 });
 it('keeps repeated story requirements scoped to stories',()=>{
  const q='这个故事太短了，我要一次讲一个长故事。';
  const context=[{id:1,sessionId:'s',role:'user' as const,content:q},{id:3,sessionId:'s',role:'user' as const,content:'讲故事需要讲长一些，并且讲完。'}];
  expect(assessMemoryAdmission({memory:'讲故事时用户希望篇幅长并完整讲完。',evidence:[q],kind:'preference',semantics},context)).toMatchObject({allow:true,retention:'durable'});
  expect(assessMemoryAdmission({memory:'讲故事时用户希望篇幅长并完整讲完。',evidence:[q],kind:'preference',semantics},context.slice(0,1)).allow).toBe(false);
 });
 it('does not turn capability questions, one-off translation, or assistant repetition into preferences',()=>{
  for(const q of ['你能不能说英语？','你可以讲一个长故事吗？','这次回复不要说英语，你知道吗？'])
   expect(assessMemoryAdmission({memory:'用户希望助手不用英语并讲长故事。',evidence:[q],kind:'preference',semantics}).allow).toBe(false);
  expect(assessMemoryAdmission({memory:'用户希望故事篇幅长。',evidence:['讲一个长故事。'],kind:'preference',semantics},[{role:'assistant',content:'用户希望故事篇幅长。'},{role:'user',content:'讲一个长故事。'}]).allow).toBe(false);
 });
});
