import {expect,it} from 'vitest';
import {assessMemoryAdmission} from '../server/memory/admission.js';
import {parseSourceCompilation} from '../server/memory/source-compiler.js';
import {sameMemoryProposition} from '../server/memory/proposition.js';
const sem={subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'};
it.each([
 ['用户最喜欢蜜獾。','我最喜欢的就是蜜獾。','durable'],
 ['用户自我认同是海鸟。','我自我认同是海鸟。','durable'],
 ['用户计划训练宠物早睡早起。','我要训练宠物早睡早起。','active'],
 ['用户希望以后不要催睡。','你不要老催我睡觉，以后不要这样说。','durable'],
 ['用户要求以后讲年代先说起止。','我说你以后就这样讲年代，先说起止。','durable'],
 ['用户希望以后说讨厌你时直接回应喜欢。','以后我说讨厌你，你就要说喜欢。','durable'],
 ['用户家里的宠物夜里发出声音。','家里的宠物晚上一直啃东西，吵得我睡不着怎么办？','durable'],
 ['用户希望平时正常对话，只在需要时写描述。','平时以正常对话为主，有必要时才补充描述。','durable'],
])('preserves substantive %s',(memory,evidence,retention)=>{
 expect(assessMemoryAdmission({memory,evidence:[evidence],kind:'preference',semantics:sem})).toMatchObject({allow:true,retention});
});
it('admits a concrete home attribute when user scope is established without requiring a repeated pronoun',()=>{
 expect(assessMemoryAdmission({memory:'用户住处的厨房是开放式的。',evidence:['单间的厨房是开放式的。'],kind:'fact',semantics:sem})).toMatchObject({allow:true,retention:'durable'});
 expect(assessMemoryAdmission({memory:'开放式厨房是什么意思？',evidence:['开放式厨房是什么意思？'],kind:'fact',semantics:sem})).toMatchObject({allow:false});
});
it('transporting an object is not a deictic memory-save shell',()=>{
 const q='我毕业以后准备把它带回家。';
 expect(()=>parseSourceCompilation(JSON.stringify({claims:[{memory:'用户计划毕业以后把宠物带回家。',kind:'interaction',evidence:[q],semantics:{...sem,category:'plan',lifecycle:'active',commitmentState:'planned',progress:'unknown'}}],dispositions:[],questions:[]}),[{id:1,role:'user',content:q}])).not.toThrow();
});
it('multi-source acquisition dates do not invent a fact validity boundary',()=>{
 const memory='用户喜欢绿茶。',sources=[{at:'2026-10-01T00:00:00Z',sessionId:'a'},{at:'2026-10-24T00:00:00Z',sessionId:'b'}];
 const record={...sem,id:'fact',memory,sources,metadata:sem,validFrom:sources[1].at,eventId:'b'};
 expect(sameMemoryProposition({memory,metadata:record},{memory,metadata:sem})).toBe(true);
 expect(sameMemoryProposition({memory,metadata:{...record,metadata:{...sem,validFrom:sources[1].at}}},{memory,metadata:sem})).toBe(false);
});
it('old automatic SQL/ISO acquisition spelling does not split one fact, while manual validity remains',()=>{
 const memory='用户的大学是海岸大学。',source={at:'2026-10-19 13:28:27',quote:'我的大学是海岸大学。'};
 const record={...sem,id:'old',memory,sources:[source],validFrom:'2026-10-19T13:28:27',metadata:{...sem,source:'dream-consolidation',validFrom:'2026-10-19T13:28:27'}};
 expect(sameMemoryProposition({memory,metadata:record},{memory,metadata:sem})).toBe(true);
 expect(sameMemoryProposition({memory,metadata:{...record,metadata:{...record.metadata,source:'manual-edit'}}},{memory,metadata:sem})).toBe(false);
});
