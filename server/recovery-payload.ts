import {createHash} from 'node:crypto';
export function recoveryPayloadHash(payload:unknown):string {
 const canonical=JSON.stringify(payload,(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])):value);
 return createHash('sha256').update(canonical).digest('hex');
}
