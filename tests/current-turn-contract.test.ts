import {afterEach,expect,it,vi} from 'vitest';
import {buildCurrentTurnContract as build} from '../server/current-turn-contract.js';
import {completeChat} from '../server/chat.js';
import {setPromptOverrideReader} from '../shared/prompt-runtime.js';
const previous='来写一段虚构日常。你刚把散落的卡片全部装进盒子，这个动作已经完成，请接着写。';
const user='乌霸盒子放上架子，给你留出桌边的位置，接着往下写。';
afterEach(()=>vi.unstubAllGlobals());
it('mirrors current progress and preceding closed collection with exact source offsets',()=>{
 const contract=build(user,[{role:'user',content:previous},{role:'assistant',content:'另有一叠卡片没整理。'}])!;
 expect(contract.task_kind).toBe('continue_after_current_narrated_state');
 expect(contract.completed_clauses.map(x=>x.quote)).toEqual(['你刚把散落的卡片全部装进盒子','这个动作已经完成','乌霸盒子放上架子','给你留出桌边的位置']);
 for(const clause of contract.completed_clauses)expect(contract.sources[clause.sourceIndex].text.slice(clause.start,clause.end)).toBe(clause.quote);
 expect(contract.completed_clauses[2].actor).toBe('unknown');
 expect(contract.role_bindings[0].recipient).toBe('assistant');
 expect(build(user.replace('给你','给我'))!.role_bindings[0].recipient).toBe('user');
 expect(contract.answer_requirement).not.toMatch(/注水|坐下|卡片|茶叶|笔/u);
});
it('retains separate affirmative clauses without manufacturing a destination',()=>{
 const contract=build('水已经烧好了，茶叶也放好了，请从下一步接着说。')!;
 expect(contract.task_kind).toBe('give_next_action_after_current_state');
 expect(contract.completed_clauses.map(x=>x.quote)).toEqual(['水已经烧好了','茶叶也放好了']);
 const mixed=build('水已经烧好了，茶叶没放好，请从下一步接着说。')!;
 expect(mixed.completed_clauses.map(x=>x.quote)).toEqual(['水已经烧好了']);
 expect(build('茶叶已经放在桌上，请从下一步接着说。')!.completed_clauses.map(x=>x.quote)).toEqual(['茶叶已经放在桌上']);
 expect(build('水已经烧好了，请把新杯子拿来，接着往下写。')!.completed_clauses.map(x=>x.quote)).toEqual(['水已经烧好了']);
});
it.each([
 '“给你留出桌边的位置”，接着往下写。',
 '我准备，给你留出桌边的位置，接着往下写。',
 '我来给你留出桌边的位置，接着往下写。',
 '明天给你留出桌边的位置，接着往下写。',
 '如果给你留出桌边的位置，接着往下写。',
 '没给你留出桌边的位置，接着往下写。',
 '难道水已经烧好了？请从下一步接着说。',
 '翻译这句话：水已经烧好了，请从下一步接着说。',
 '水已经烧好了，请重新烧水，从下一步接着说。',
 '[语音识别待核，不能视为已确认原话]\n水已经烧好了，请从下一步接着说。',
])('rejects nonactual, quoted, pending or reopened sources: %s',value=>expect(build(value)).toBeUndefined());
it('does not obtain completion from assistant, pending or oversized sources',()=>{
 expect(build('接着往下写。',[{role:'assistant',content:previous}])).toBeUndefined();
 expect(build('接着往下写。',[{role:'user',content:previous,recognition:{status:'pending'}}])).toBeUndefined();
 expect(build('接着往下写。',[{role:'user',content:'[语音识别待核]\n'+previous}])).toBeUndefined();
 expect(build('接着往下写。',[{role:'user',content:'字'.repeat(2100)+previous}])).toBeUndefined();
 expect(build(user,[],{sourceStatus:'pending'})).toBeUndefined();
 expect(build('今天很开心。')).toBeUndefined();
 expect(build('水已经烧好了，请从下一步接着说。',[{role:'assistant',content:'茶叶也放好了。'}])!.completed_clauses).toHaveLength(1);
});
async function capture(current:string,extra:Record<string,unknown>={}) {
 const bodies:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:unknown,options:RequestInit)=>{
  bodies.push(JSON.parse(options.body as string));
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:'我陪着用户。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
 }));
 await completeChat({requested:'deepseek',system:'完整原始人设与既有设置',user:current,history:[{role:'user',content:previous},{role:'assistant',content:'原生历史回答'}],env:{DEEPSEEK_API_KEY:'fixture',SUMOER_REPLY_EDIT_DEADLINE_MS:'0'},retrievalMode:'preflight',groundedReply:true,
  preflightPlanner:()=>async()=>({memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false}),...extra});
 return bodies[0];
}
it('adds only penultimate receipt data, preserving leading system/native history/user-last',async()=>{
 const body=await capture(user);
 expect(body.messages[0].content.startsWith('完整原始人设与既有设置')).toBe(true);
 expect(body.messages.slice(1,-2)).toEqual([{role:'user',content:previous},{role:'assistant',content:'原生历史回答'}]);
 expect(body.messages.at(-1)).toEqual({role:'user',content:user});
 const receipt=JSON.parse(body.messages.at(-2).content);
 expect(receipt.kind).toBe('actual_retrieval_receipts');
 expect(receipt.current_turn_contract.completed_clauses.some((x:any)=>x.quote==='你刚把散落的卡片全部装进盒子')).toBe(true);
 expect(body.thinking).toEqual({type:'disabled'});
 const restore=setPromptOverrideReader(id=>id==='agent.preflight-grounding-rules'?'用户自定义来源策略':undefined);
 try {
  const custom=await capture(user);
  expect(JSON.parse(custom.messages.at(-2).content)).not.toHaveProperty('current_turn_contract');
 }finally{restore();}
 const pending=await capture(user,{currentUserSourceStatus:'pending'});
 expect(JSON.parse(pending.messages.at(-2).content)).not.toHaveProperty('current_turn_contract');
 expect(pending.messages.at(-1).content).toBe(user);
 const plain=await capture('今天很开心。');
 expect(JSON.parse(plain.messages.at(-2).content)).not.toHaveProperty('current_turn_contract');
 expect(plain.messages[0]).toEqual(body.messages[0]);
});
