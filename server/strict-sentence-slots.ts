/** Incremental JSON string-object reader. Never invents or truncates a sentence. */
export function strictSentenceSlots(keys:string[],patterns:string[],validCount:(text:string)=>boolean,onSlot:(text:string)=>void) {
  let input='',released=0;
  const fail=()=>{throw new Error('本次答复格式无效。');};
  function parse(final=false) {
    let i=0;const values=new Map<string,string>();
    const ws=()=>{while(/\s/u.test(input[i]??'')&&i<input.length)i++;};
    const string=():string|undefined=>{
      if(i===input.length)return undefined;
      if(input[i]!== '"')return fail();
      const start=i++;let escaped=false;
      while(i<input.length){const c=input[i++];if(!escaped&&c==='"'){try{return JSON.parse(input.slice(start,i));}catch{return fail();}}if(!escaped&&c==='\\')escaped=true;else escaped=false;}
      return undefined;
    };
    ws();if(i===input.length){if(final)fail();return;}
    if(input[i++]!=='{')fail();ws();
    let closed=false;
    while(i<input.length){
      if(input[i]==='}'){i++;closed=true;break;}
      const key=string();if(key===undefined)break;
      if(!keys.includes(key)||values.has(key))fail();ws();if(i===input.length)break;if(input[i++]!==':')fail();ws();
      const value=string();if(value===undefined)break;
      const index=keys.indexOf(key);
      if(!new RegExp(patterns[index],'u').test(value)||(value!==''&&!validCount(value)))fail();
      values.set(key,value);
      // JSON object order is arbitrary; only release the contiguous sentence prefix.
      while(released<keys.length&&values.has(keys[released])){const text=values.get(keys[released++])!;if(text)onSlot(text);}
      ws();if(i===input.length)break;
      if(input[i]==='}'){i++;closed=true;break;}
      if(input[i++]!==',')fail();ws();if(input[i]==='}')fail();
    }
    if(closed){ws();if(i!==input.length||values.size!==keys.length)fail();}
    if(final&&!closed)fail();
  }
  return {push(delta:string){input+=delta;if(input.length>64000)fail();parse();},finish(){parse(true);return input;}};
}
