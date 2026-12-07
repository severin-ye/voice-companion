import {describe,expect,it,vi} from 'vitest';
import {isDeepStrictEqual} from 'node:util';
import {heldStateDigests} from '../server/memory/held-state.js';

const ids=new Set(['held','held/雪','__proto__','absent']);
const digest=(value:unknown)=>heldStateDigests(JSON.stringify(value),ids,'ledger');

describe('bounded held-state JSON selection',()=>{
 it('ignores object key order and skipped state while retaining arrays, types and -0',()=>{
  const before=digest({records:{held:{z:2,a:{right:true,left:['a',1,null]}}},versions:{held:[{version:1}]},skipped:1});
  expect(digest({skipped:{changed:true},versions:{held:[{version:1}]},records:{held:{a:{left:['a',1,null],right:true},z:2}}})).toEqual(before);
  for(const changed of [{z:2,a:{right:true,left:[1,'a',null]}},{z:2,a:{right:true,left:['a','1',null]}},null,false,[]]){
   expect(digest({records:{held:changed},versions:{held:[{version:1}]}}).get('held')).not.toBe(before.get('held'));
  }
  expect(heldStateDigests('{"held":-0}',ids,'dates').get('held')).not.toBe(heldStateDigests('{"held":0}',ids,'dates').get('held'));
  expect(heldStateDigests('{"held":-0.0e10}',ids,'dates')).toEqual(heldStateDigests('{"held":-0}',ids,'dates'));
  expect(heldStateDigests('{"held":1e400}',ids,'dates')).toEqual(heldStateDigests('{"held":10e399}',ids,'dates'));
  expect(heldStateDigests('{"held":"\\ud800"}',ids,'dates')).not.toEqual(heldStateDigests('{"held":"�"}',ids,'dates'));
 });

 it('distinguishes missing, null, empty and changed versions',()=>{
  const missing=digest({});
  expect(missing.size).toBe(ids.size);
  for(const entry of [null,{},[],false,0,''])expect(digest({records:{held:entry}}).get('held')).not.toBe(missing.get('held'));
  expect(digest({records:{held:{same:true}},versions:{held:[]}}).get('held')).not.toBe(digest({records:{held:{same:true}},versions:{held:[1]}}).get('held'));
  expect(digest({records:{},versions:{}})).toEqual(missing);
  expect(missing.get('__proto__')).toBe(missing.get('absent'));
 });

 it('matches JSON.parse duplicate and escaped key semantics, including parent replacement',()=>{
  const raw=String.raw`{"records":{"held":{"old":1},"held/雪":"gone"},"recor\u0064s":{"\u0068eld":{"x":1,"x":2},"held\/\u96ea":"\\\"\b\f\n\r\t\/","__proto__":{"ok":true}},"versions":{"held":[1]},"vers\u0069ons":{"held":[2],"held":[3]},"ignored":{"held":false}}`;
  expect(heldStateDigests(raw,ids,'ledger')).toEqual(digest(JSON.parse(raw)));
  expect(heldStateDigests('{"records":{"held":1},"records":{}}',ids,'ledger')).toEqual(digest({records:{}}));
  expect(heldStateDigests('{"versions":{"held":1},"versions":{}}',ids,'ledger')).toEqual(digest({versions:{}}));
  expect(heldStateDigests('{"held":1,"\\u0068eld":2}',ids,'dates')).toEqual(heldStateDigests('{"held":2}',ids,'dates'));
 });

 it('checks the whole skipped JSON syntax and rejects unexpected root or parent shapes',()=>{
  const malformed=[
   '', '{}x','{} {}','\ufeff{}',
   '{','{"x"','{"x":','{"x":1','{"x":1,}','{"x" 1}','{"x":1 "y":2}',
   '{x:1}','{"x":undefined}','{"x":NaN}','{"x":Infinity}','{"x":+1}',
   '{"x":01}','{"x":-01}','{"x":.1}','{"x":1.}','{"x":1e}','{"x":1e+}',
   '{"x":tru}','{"x":falsex}','{"x":nul}','{"x":[1,]}','{"x":[,1]}',
   '{"x":[1 2]}','{"x":{"a":1,}}','{"x":"unterminated}',
   String.raw`{"x":"\q"}`,String.raw`{"x":"\u123x"}`,String.raw`{"x":"\u123"}`,
   '{"x":"line\nbreak"}','{"x":"control\u0000"}','{"x":/*comment*/1}',
  ];
  for(const raw of malformed){
   expect(()=>JSON.parse(raw),raw).toThrow();
   expect(()=>heldStateDigests(raw,ids,'ledger'),raw).toThrow(SyntaxError);
   expect(()=>heldStateDigests(raw,ids,'dates'),raw).toThrow(SyntaxError);
  }
  for(const raw of ['null','true','0','"text"','[]']){
   expect(()=>heldStateDigests(raw,ids,'ledger')).toThrow(SyntaxError);
   expect(()=>heldStateDigests(raw,ids,'dates')).toThrow(SyntaxError);
  }
  for(const parent of ['null','[]','1','"text"','false']){
   expect(()=>heldStateDigests(`{"records":${parent}}`,ids,'ledger')).toThrow(SyntaxError);
   expect(()=>heldStateDigests(`{"versions":${parent}}`,ids,'ledger')).toThrow(SyntaxError);
  }
  // No IDs is still a validating operation.
  expect(()=>heldStateDigests('{"skipped":[false,]}',new Set(),'dates')).toThrow(SyntaxError);
 });

 it('bounds nesting before recursive parsing can exhaust the stack',()=>{
  const nested=(count:number)=>'{"skip":'+'['.repeat(count)+'0'+']'.repeat(count)+'}';
  expect(()=>heldStateDigests(nested(128),ids,'ledger')).not.toThrow();
  expect(()=>heldStateDigests(nested(300),ids,'ledger')).toThrow(SyntaxError);
  const heldNested='{"records":{"held":'+'['.repeat(300)+'0'+']'.repeat(300)+'}}';
  expect(()=>heldStateDigests(heldNested,ids,'ledger')).toThrow(SyntaxError);
 });

 it('never materializes a large unselected branch or its large property name',()=>{
  const raw=JSON.stringify({records:{unselected:{['k'.repeat(8192)]:'x'.repeat(4*1024*1024)},held:{tiny:true}},versions:{held:[1]}});
  const original=JSON.parse;
  const lengths:number[]=[];
  const spy=vi.spyOn(JSON,'parse').mockImplementation((text:string)=>{
   lengths.push(text.length);
   if(text.length>1024)throw Error('unexpected bulk parse');
   return original(text);
  });
  try{
   expect(heldStateDigests(raw,ids,'ledger').get('held')).toMatch(/^[a-f0-9]{64}:[a-f0-9]{64}$/);
   expect(Math.max(...lengths)).toBeLessThan(1024);
   expect(lengths).toHaveLength(7); // candidate keys and selected values only
  }finally{spy.mockRestore();}
 });

 it('agrees with full JSON.parse selection and deep equality on 240 generated documents',()=>{
  let seed=0x12345678;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/0x100000000;};
  const scalar=():unknown=>[null,true,false,Math.round(random()*1000)/10,'引号"斜线\\雪\n','',0][Math.floor(random()*7)];
  const generate=(depth:number):unknown=>{
   if(!depth||random()<0.5)return scalar();
   if(random()<0.5)return Array.from({length:Math.floor(random()*4)},()=>generate(depth-1));
   const result:Record<string,unknown>=Object.create(null);
   for(let i=0;i<Math.floor(random()*4);i++)result[`key${i}雪`]=generate(depth-1);
   return result;
  };
  const reorder=(item:unknown):unknown=>{
   if(Array.isArray(item))return item.map(reorder);
   if(item&&typeof item==='object')return Object.fromEntries(Object.entries(item).reverse().map(([key,value])=>[key,reorder(value)]));
   return item;
  };
  for(let iteration=0;iteration<240;iteration++){
   const records:Record<string,unknown>=Object.create(null),versions:Record<string,unknown>=Object.create(null);
   for(const id of ids){if(random()<0.8)records[id]=generate(4);if(random()<0.8)versions[id]=generate(3);}
   records.unselected=scalar();versions.unselected=scalar();
   const root={records,versions,skip:generate(5)};
   // Add duplicate JSON keys and escaped selected keys; full parse is the reference.
   const raw=JSON.stringify(root).replace('"records":{','"records":{"held":"overwritten",').replace('"versions":{','"versions":{"held":"overwritten",').replaceAll('"held/雪":','"held\\/\\u96ea":');
   const parsed=JSON.parse(raw);
   const actual=heldStateDigests(raw,ids,'ledger');
   expect(actual).toEqual(digest(parsed));
   expect(actual).toEqual(digest(reorder(parsed)));
   const edited=structuredClone(parsed);
   edited.records.held=generate(4);
   const equal=isDeepStrictEqual(parsed.records.held,JSON.parse(JSON.stringify(edited)).records.held);
   expect(actual.get('held')===digest(edited).get('held')).toBe(equal);
   const dateRaw=JSON.stringify(parsed.records);
   expect(heldStateDigests(dateRaw,ids,'dates')).toEqual(heldStateDigests(JSON.stringify(reorder(parsed.records)),ids,'dates'));
  }
 });
});
