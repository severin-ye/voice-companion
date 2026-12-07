import {describe,it,expect} from 'vitest';
import {parseSourceCompilation,adoptedCommunicationAnchors} from '../server/memory/source-compiler.js';
const pref={memory:'用户要求助手与自己说话时不能使用英语。',kind:'preference',evidence:['你和我说话不能说英语，你知道吗？'],semantics:{subject:'user',world:'real',category:'communication_preference',priority:'P1',lifecycle:'durable'}};
describe('bounded source batch handling',()=>{
 it('keeps a valid directive while discarding unrelated nonvaluable question history in new extraction',()=>{
  const noise={memory:'用户询问一个计算题。',kind:'interaction',evidence:['这个数怎么计算？'],semantics:{subject:'user',world:'real',category:'event',priority:'P3',lifecycle:'durable'}};
  const turns=[{id:1,sessionId:'s',role:'user' as const,content:pref.evidence[0]},{id:2,sessionId:'s',role:'user' as const,content:noise.evidence[0]}];
  const raw=JSON.stringify({claims:[noise,pref],dispositions:[],questions:[]});
  expect(parseSourceCompilation(raw,turns,[],undefined,[],false,true).claims.map(c=>c.memory)).toEqual([pref.memory]);
  expect(()=>parseSourceCompilation(JSON.stringify({claims:[{...noise,evidence:['并不存在的原话']}],dispositions:[],questions:[]}),turns,[],undefined,[],false,true)).toThrow();
 });
 it('surfaces only concrete guidance with a valid later adoption',()=>{
  const advice='回答时应把长句拆短，保留具体的人正在做的事。判断一句话换成谁都成立时，应删掉空话。';
  const text='已经保存下来的只有不要有AI味，具体要求没留下。\n\n'+advice;
  const turns=[{id:1,sessionId:'s',role:'assistant' as const,content:text},{id:2,sessionId:'s',role:'user' as const,content:'把这些建议存在你的记忆里。'}];
  expect(adoptedCommunicationAnchors(turns).map(x=>x.quote)).toEqual([advice]);
  expect(adoptedCommunicationAnchors(turns.slice(0,1))).toEqual([]);
  expect(adoptedCommunicationAnchors([turns[0],{...turns[1],content:'不要保存这些建议。'}])).toEqual([]);
 });
 it('repairs a paraphrase only by retaining exact paired adopted guidance',()=>{
  const advice='回答时应把长句拆短，保留具体的人正在做的事。判断一句话换成谁都成立时，应删掉空话。';
  const adoption='把这些建议存在你的记忆里。';
  const turns=[{id:1,sessionId:'s',role:'assistant' as const,content:advice},{id:2,sessionId:'s',role:'user' as const,content:adoption}];
  const c={...pref,memory:'用户希望助手说话自然，避免套话。',evidence:[adoption],contextEvidence:[{turnId:1,role:'assistant',quote:advice}]};
  const raw=JSON.stringify({claims:[c],dispositions:[],questions:[]});
  expect(parseSourceCompilation(raw,turns,[],undefined,[],false,true).claims[0].memory).toBe(advice);
  expect(()=>parseSourceCompilation(raw,turns.slice(0,1),[],undefined,[],false,true)).toThrow();
 });
});
