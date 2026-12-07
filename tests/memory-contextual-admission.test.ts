import {expect,it} from 'vitest';
import {assessMemoryAdmission} from '../server/memory/admission.js';
import type {DreamTurn} from '../server/memory/dream-evidence.js';
const prior='以前我说过喜欢给备用资料柜使用红色文件夹。';
const current='现在换成绿色请更新，但没执行成功就别说已经改好了。';
const memory='用户现在喜欢给备用资料柜使用绿色文件夹。';
const turns:DreamTurn[]=[{id:1,sessionId:'s',role:'user',content:prior},{id:2,sessionId:'s',role:'user',content:current}];
const claim=(body=memory,evidence=[prior,current])=>({memory:body,evidence,kind:'preference',semantics:{subject:'user',world:'real',category:'stable_fact',lifecycle:'durable'}});
it('admits the exact single color correction using both full original quotes',()=>{expect(assessMemoryAdmission(claim(),turns)).toMatchObject({allow:true,classification:'stable_preference',retention:'durable'});});
it.each([
 ['missing current evidence',memory,[prior]],
 ['old value as current','用户现在喜欢给备用资料柜使用红色文件夹。',[prior,current]],
 ['different value','用户现在喜欢给备用资料柜使用蓝色文件夹。',[prior,current]],
 ['extra attribute','用户现在喜欢给备用资料柜使用绿色塑料文件夹。',[prior,current]],
 ['different object','用户现在喜欢给常用资料柜使用绿色文件夹。',[prior,current]],
 ['polarity reversal','用户现在不喜欢给备用资料柜使用绿色文件夹。',[prior,current]],
] as const)('rejects %s',(_name,body,evidence)=>{expect(assessMemoryAdmission(claim(body,[...evidence]),turns).allow).toBe(false);});
it('does not promote the historical statement without its actual current update',()=>{expect(assessMemoryAdmission(claim('用户现在喜欢给备用资料柜使用红色文件夹。',[prior]),turns.slice(0,1)).allow).toBe(false);expect(assessMemoryAdmission(claim(),turns.slice(0,1)).allow).toBe(false);});
it('rejects pending, different-session and intervening-topic pairs',()=>{
 for(const changed of [
  [{...turns[0],recognition:{id:'pending',status:'pending' as const}},turns[1]],
  [turns[0],{...turns[1],recognition:{id:'pending',status:'pending' as const}}],
  [{...turns[0],sessionId:'other'},turns[1]],
  [turns[0],{role:'user' as const,content:'今天聊工作。',sessionId:'s'},turns[1]],
 ])expect(assessMemoryAdmission(claim(),changed).allow).toBe(false);
});
it.each(['引用：'+current,'假设'+current,'现在换成角色绿色请更新。'])('rejects excluded commands %s',content=>{expect(assessMemoryAdmission(claim(memory,[prior,content]),[turns[0],{...turns[1],content}]).allow).toBe(false);});

it('keeps unrelated historical candidates on their existing admission path',()=>{
 const fact='我在海岸大学学习。';const historical={id:0,sessionId:'s',role:'user' as const,content:fact};
 expect(assessMemoryAdmission({memory:'用户在海岸大学学习。',evidence:[fact],kind:'fact',semantics:{subject:'user',world:'real',category:'stable_fact',lifecycle:'durable'}},[historical,...turns]).allow).toBe(true);
});
it('preserves original negative polarity instead of converting dislike into liking',()=>{
 const negative=prior.replace('喜欢','不喜欢');const negativeTurns=[{...turns[0],content:negative},turns[1]];
 expect(assessMemoryAdmission(claim(memory.replace('喜欢','不喜欢'),[negative,current]),negativeTurns).allow).toBe(true);
 expect(assessMemoryAdmission(claim(memory,[negative,current]),negativeTurns).allow).toBe(false);
});
it('does not infer a new object or accept multiple original color attributes',()=>{
 const original=prior.replace('红色文件夹','红色文件夹和蓝色书签');
 expect(assessMemoryAdmission(claim('用户现在喜欢给备用资料柜使用绿色文件夹和蓝色书签。',[original,current]),[{...turns[0],content:original},turns[1]]).allow).toBe(false);
 const changed='现在换成绿色书签请更新。';expect(assessMemoryAdmission(claim('用户现在喜欢给备用资料柜使用绿色书签。',[prior,changed]),[turns[0],{...turns[1],content:changed}]).allow).toBe(false);
});
