import {parseMemoryCardText} from './cards.js';
import type {MemoryQueryResult} from './query.js';
const colors=/红色|绿色|蓝色|黄色|黑色|白色|紫色|橙色|灰色|棕色|粉色|青色|褐色/gu;
const excluded=/(?:假设|假如|如果|要是|引用|比较|对比|分别|以及|或者|还是|和|与|、|同时|然后|再|owner|年龄|亲密|人设)|[“”「」『』"'‘’`：:，,；;\n]/iu;
const normalize=(s:string)=>s.replace(/^(?:用户|用户|我)/u,'').replace(/^(?:现在|目前)/u,'').replace(/更喜欢|(?<!不)喜欢|偏好|习惯/gu,'');
/** Exact frame only. No fuzzy synonyms, omitted context or negation deletion. */
export function literalColorFrame(raw:string,question=false):string|undefined {
 const text=question?raw.trim():parseMemoryCardText(raw).content.trim().replace(/[。.!！]$/u,'');
 if(excluded.test(text))return;
 if(question){const m=text.match(/^你[。．，,、；;？?!！\s]*(?:还记得|记得|记不记得)我([^。！？!?]{0,70}?)(?:什么|哪种)颜色(?:的)?([^。！？!?]{1,30})吗[？?]?$/u);if(!m)return;const pre=normalize('我'+m[1]);return pre+'\0'+m[2];}
 if(!/^(?:用户|用户|我)/u.test(text)||!/(?:不喜欢|更喜欢|喜欢|偏好|习惯)/u.test(text))return;
 const matches=[...text.matchAll(colors)];if(matches.length!==1)return;const m=matches[0];
 if(!/(?:用|穿|戴|选|拿|喜欢|偏好|习惯|的|是)$/u.test(text.slice(0,m.index)))return;
 const object=text.slice(m.index!+m[0].length).replace(/^的/u,'');if(!object)return;
 return normalize(text.slice(0,m.index))+'\0'+object;
}
export function eligibleLiteralPreference(s:{kind?:string;subject?:string;world?:string;category?:string;lifecycle?:string;status?:string;evidenceStatus?:string}):boolean {
 return s.kind==='preference'&&s.subject==='user'&&s.world==='real'&&s.category==='stable_fact'&&s.lifecycle==='durable'&&s.status==='current'&&['direct','confirmed'].includes(String(s.evidenceStatus));
}
/** A server-issued marker is necessary, then recheck the exact unique source. */
export function exactPreferenceAnswer(query:string,receipt:unknown):string|undefined {
 const r=receipt as Partial<MemoryQueryResult>|undefined,frame=literalColorFrame(query,true);
 if(!frame||r?.status!=='ok'||r.exactPreference?.query!==query||r.sources?.length!==1||r.review?.length)return;
 const source=r.sources[0];if(source.id!==r.exactPreference.id||!eligibleLiteralPreference(source)||source.allowedUse==='review_only'||!source.turnSources?.length||literalColorFrame(source.memory)!==frame)return;
 return parseMemoryCardText(source.memory).content.replace(/^(?:用户|我)/u,'用户');
}
