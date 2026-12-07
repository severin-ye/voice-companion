import {createHash} from 'node:crypto';

const MAX_DEPTH=256;
const MISSING='missing';

// JSON values only: sort object keys, retain array order and distinguish -0.
function valueDigest(value:unknown):string{
 const hash=createHash('sha256');
 const visit=(item:unknown):void=>{
  if(item===null){hash.update('null;');return;}
  if(typeof item==='string'){hash.update('s').update(JSON.stringify(item)).update(';');return;}
  if(typeof item==='number'){hash.update('n').update(Object.is(item,-0)?'-0':String(item)).update(';');return;}
  if(typeof item==='boolean'){hash.update(item?'true;':'false;');return;}
  if(Array.isArray(item)){
   hash.update('[');for(const entry of item)visit(entry);hash.update(']');return;
  }
  hash.update('{');
  for(const key of Object.keys(item as object).sort()){
   hash.update(JSON.stringify(key)).update(':');visit((item as Record<string,unknown>)[key]);
  }
  hash.update('}');
 };
 visit(value);return hash.digest('hex');
}

/**
 * Validate the complete JSON text but parse only held values, one at a time.
 * Returns every requested ID, including a distinct missing-value digest. Ledger
 * parents must be objects; duplicate keys have JSON.parse's last-key-wins rule.
 * Memory beyond the input is bounded by held digests, one held value and depth;
 * skipped strings/objects are scanned without constructing their values.
 */
export function heldStateDigests(raw:string,ids:ReadonlySet<string>,mode:'ledger'|'dates'):Map<string,string>{
 let position=0;
 const records=new Map<string,string>(),versions=new Map<string,string>();
 const fail=():never=>{throw new SyntaxError('Invalid held-memory JSON state');};
 const whitespace=()=>{
  while(position<raw.length){
   const c=raw.charCodeAt(position);
   if(c!==32&&c!==9&&c!==10&&c!==13)break;
   position++;
  }
 };
 const stringEnd=()=>{
  if(raw.charCodeAt(position++)!==34)fail();
  while(position<raw.length){
   const c=raw.charCodeAt(position++);
   if(c===34)return;
   if(c<32)fail();
   if(c!==92)continue;
   const escaped=raw.charCodeAt(position++);
   if(escaped===117){
    for(let i=0;i<4;i++){
     const hex=raw.charCodeAt(position++);
     if(!((hex>=48&&hex<=57)||(hex>=65&&hex<=70)||(hex>=97&&hex<=102)))fail();
    }
   }else if(escaped!==34&&escaped!==92&&escaped!==47&&escaped!==98&&escaped!==102&&escaped!==110&&escaped!==114&&escaped!==116)fail();
  }
  fail();
 };
 const numberEnd=()=>{
  if(raw[position]==='-')position++;
  if(raw[position]==='0')position++;
  else{
   if(!(raw.charCodeAt(position)>=49&&raw.charCodeAt(position)<=57))fail();
   do{position++;}while(raw.charCodeAt(position)>=48&&raw.charCodeAt(position)<=57);
  }
  if(raw[position]==='.'){
   position++;
   if(!(raw.charCodeAt(position)>=48&&raw.charCodeAt(position)<=57))fail();
   do{position++;}while(raw.charCodeAt(position)>=48&&raw.charCodeAt(position)<=57);
  }
  if(raw[position]==='e'||raw[position]==='E'){
   position++;
   if(raw[position]==='+'||raw[position]==='-')position++;
   if(!(raw.charCodeAt(position)>=48&&raw.charCodeAt(position)<=57))fail();
   do{position++;}while(raw.charCodeAt(position)>=48&&raw.charCodeAt(position)<=57);
  }
 };
 type MemberVisitor=(key:string|undefined,depth:number)=>void;
 // Only candidate keys need decoding. Even a huge skipped property name does
 // not reach JSON.parse; six source characters suffice per escaped code unit.
 const idKeyLimit=Array.from(ids).reduce((n,id)=>Math.max(n,id.length),0)*6+2;
 const object=(depth:number,visitor?:MemberVisitor,keyLimit=0)=>{
  if(depth>MAX_DEPTH||raw[position++]!=='{')fail();
  whitespace();if(raw[position]==='}'){position++;return;}
  while(true){
   const start=position;stringEnd();
   const key=visitor&&position-start<=keyLimit?JSON.parse(raw.slice(start,position)) as string:undefined;
   whitespace();if(raw[position++]!==':')fail();whitespace();
   if(visitor)visitor(key,depth+1);else value(depth+1);
   whitespace();
   if(raw[position]==='}'){position++;return;}
   if(raw[position++]!==',')fail();whitespace();
  }
 };
 const value=(depth:number):void=>{
  if(depth>MAX_DEPTH)fail();
  const c=raw[position];
  if(c==='{'){object(depth);return;}
  if(c==='['){
   position++;whitespace();if(raw[position]===']'){position++;return;}
   while(true){
    value(depth+1);whitespace();
    if(raw[position]===']'){position++;return;}
    if(raw[position++]!==',')fail();whitespace();
   }
  }
  if(c==='"'){stringEnd();return;}
  for(const literal of ['true','false','null']){
   if(raw.startsWith(literal,position)){position+=literal.length;return;}
  }
  numberEnd();
 };
 const selected=(target:Map<string,string>):MemberVisitor=>(id,depth)=>{
  const start=position;value(depth);
  if(id!==undefined&&ids.has(id))target.set(id,valueDigest(JSON.parse(raw.slice(start,position))));
 };
 whitespace();
 if(raw[position]!=='{')fail();
 if(mode==='dates')object(1,selected(records),idKeyLimit);
 else object(1,(key,depth)=>{
  if(key==='records'||key==='versions'){
   const target=key==='records'?records:versions;
   target.clear();object(depth,selected(target),idKeyLimit);
  }else value(depth);
 },'versions'.length*6+2);
 whitespace();if(position!==raw.length)fail();
 const result=new Map<string,string>();
 for(const id of ids){
  const record=records.get(id)??MISSING;
  result.set(id,mode==='ledger'?`${record}:${versions.get(id)??MISSING}`:record);
 }
 return result;
}
