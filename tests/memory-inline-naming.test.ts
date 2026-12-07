import {expect,it} from 'vitest';
import {concreteInlineNamingAssertion,saveObjectShell} from '../server/memory/admission.js';
import {parseSourceCompilation} from '../server/memory/source-compiler.js';
import {evidenceGuard} from '../server/memory/evidence.js';
import type {DreamTurn} from '../server/memory/dream-evidence.js';

const semantics={subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'};
const compile=(memory:string,q:string,turns:DreamTurn[]=[{id:1,role:'user',content:q}])=>parseSourceCompilation(JSON.stringify({claims:[{memory,kind:'fact',evidence:[q],semantics}],dispositions:[],questions:[]}),turns);

it.each([
 ['我把自己的便签盒命名为霁蓝七三一，请记住这个名字。','用户把自己的便签盒命名为霁蓝七三一。'],
 ['我将自己的工具箱取名为松涛九号；请保存这个名字。','用户将自己的工具箱取名为松涛九号。'],
])('keeps an inline concrete naming assertion and original user source: %s',(q,memory)=>{
 expect(concreteInlineNamingAssertion(q)).toBe(true);
 expect(saveObjectShell(q)).toBe(false);
 expect(saveObjectShell(memory.replace(/。$/u,'，要求记住这个名字。'))).toBe(false);
 const result=compile(memory,q);
 expect(result.claims).toHaveLength(1);
 expect(result.claims[0].evidence).toEqual([q]);
 expect(evidenceGuard({title:'所属物名称',content:memory,kind:'fact'},{...semantics,evidence:[q],contextTurns:[{id:1,role:'user',content:q}]})).toBe(true);
});

it.each([
 '请记住这个名字。',
 '如果我把自己的便签盒命名为霁蓝七三一，请记住这个名字。',
 '我把自己的便签盒命名为霁蓝七三一了吗？请记住这个名字。',
 '我把自己的便签盒没有命名为霁蓝七三一，请记住这个名字。',
 '你建议我把自己的便签盒命名为霁蓝七三一，请记住这个名字。',
 '我把自己的便签盒命名为这个，请记住这个名字。',
 '请记住这个名字，我把自己的便签盒命名为霁蓝七三一。',
])('does not resolve an unasserted or missing preceding naming clause: %s',q=>{
 expect(concreteInlineNamingAssertion(q)).toBe(false);
 expect(()=>compile('用户把自己的便签盒命名为霁蓝七三一。',q)).toThrow();
});

it('does not borrow an unconfirmed assistant assertion or fabricate the user quote',()=>{
 const q='请记住这个名字。',fact='我把自己的便签盒命名为霁蓝七三一。';
 expect(()=>compile('用户把自己的便签盒命名为霁蓝七三一。',q,[{id:1,role:'assistant',content:fact},{id:2,role:'user',content:q}])).toThrow();
 expect(()=>compile('用户把自己的便签盒命名为霁蓝七三一。',fact,[{id:1,role:'assistant',content:fact}])).toThrow();
});

it('continues rejecting a save shell even with a concrete naming fact elsewhere in evidence',()=>{
 expect(()=>compile('用户要求记住这个名字。','我把自己的便签盒命名为霁蓝七三一，请记住这个名字。')).toThrow();
});
