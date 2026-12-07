import {expect,it,vi} from 'vitest';
import * as shared from '../shared/memory-write.js';
import {SumoerMemory} from '../server/memory.js';
import {captureVoiceRecognition,persistRecognitionEvidence} from '../server/asr-evidence.js';
const prior='以前我说过喜欢红色文件夹。';
const request='现在换成绿色；请更新，但没执行成功就别说已经改好了。';
const parse=(history:any[],status?:'clear'|'pending')=>(shared as any).resolveContextualPreferenceCorrection(request,history,status);
it('resolves only the immediately preceding real preference and preserves raw sources',()=>{
 expect(parse([{role:'user',content:prior},{role:'assistant',content:'知道了'},{role:'user',content:request}])).toEqual({value:'绿色',previousUserStatement:prior});
 for(const content of ['今天几点？','假设我喜欢红色文件夹。','我喜欢称呼用户。','我喜欢未成年角色。','[语音识别待核，不能视为已确认原话]\n'+prior])expect(parse([{role:'user',content:prior},{role:'user',content}])).toBeUndefined();
 expect(parse([{role:'assistant',content:prior}])).toBeUndefined();
 expect(parse([{role:'user',content:prior,recognition:{status:'pending'}}])).toBeUndefined();
 expect(parse([{role:'user',content:prior}],'pending')).toBeUndefined();
});
it('prepares a contextual update through the existing raw-source clarification path once',async()=>{
 const states=new Map<string,string>();const store={getState:(k:string)=>states.get(k),setState:(k:string,v:string)=>states.set(k,v)} as any;
 const service=new SumoerMemory(store,'unused',{});const ensure=vi.spyOn(service,'ensureTurnMemory').mockResolvedValue(shared.memoryWriteReceipt({written:1}));
 const turns=[{role:'user' as const,content:prior},{role:'assistant' as const,content:'知道了'},{role:'user' as const,content:request}];
 const input={sessionId:'s',responseId:'r',userText:request,turns};
 expect((await service.prepareMemoryTurn(input)).receipt?.status).toBe('written');
 await service.prepareMemoryTurn(input);
 expect(ensure).toHaveBeenCalledOnce();expect(ensure.mock.calls[0]?.[0]).toMatchObject({userText:request,clarification:{request,target:prior,confirmationEvidence:[request]},turns});
});
it('the real durable guard accepts both raw sources and preserves the current request as evidence',async()=>{
 const states=new Map<string,string>();const store={getState:(k:string)=>states.get(k),setState:(k:string,v:string)=>states.set(k,v)} as any;
 const service=new SumoerMemory(store,'unused',{});
 const remember=vi.spyOn(service,'rememberTurn').mockResolvedValue(shared.memoryWriteReceipt({written:1}));
 const turns=[{role:'user' as const,content:prior},{role:'user' as const,content:request}];
 const result=await service.prepareMemoryTurn({sessionId:'s',responseId:'durable',userText:request,turns});
 expect(result.receipt?.status).toBe('written');expect(remember).toHaveBeenCalledOnce();
 expect(remember.mock.calls[0]?.[0]).toBe(request);expect(remember.mock.calls[0]?.[3]).toEqual([request]);
 expect(JSON.parse(states.get('mem0.turn-write.v1.durable')!).input.userText).toBe(request);
});
it('checks persisted pending recognition and rejects missing referenced recognition proof',async()=>{
 for(const source of ['prior-pending','current-pending','missing-proof']){
  const states=new Map<string,string>();
  const turns=[{role:'user' as const,id:1,sessionId:'s',content:prior,recognition:source==='missing-proof'?{id:'missing',status:'clear' as const}:undefined},{role:'user' as const,id:2,sessionId:'s',operationId:'r',content:request}];
  const store={getState:(k:string)=>states.get(k),setState:(k:string,v:string)=>states.set(k,v),listSessionTurns:()=>turns} as any;
  if(source!=='missing-proof'){
   const turn=turns[source==='prior-pending'?0:1];
   persistRecognitionEvidence(store,turn,{...captureVoiceRecognition({rawText:turn.content,pcm:Buffer.from([1,2]),sessionId:'s'}),mode:'legacy-reviewed',status:'pending'});
  }
  const service=new SumoerMemory(store,'unused',{});const ensure=vi.spyOn(service,'ensureTurnMemory');
  const result=await service.prepareMemoryTurn({sessionId:'s',responseId:'r',userText:request,turns});
  expect(ensure).not.toHaveBeenCalled();
  if(source==='current-pending')expect(result.receipt?.issues?.[0].code).toBe('asr_source_pending');
 }
});

it('uses explicit update commands as value boundaries without relying on ASR punctuation',()=>{
 const previousUserStatement='以前我说过喜欢给备用资料柜使用红色文件夹。';
 for(const command of ['请更新','请保存','请记录','请修改','请你更新','麻烦更新','麻烦你更新','麻烦你保存','麻烦你记录','麻烦你修改']){
  for(const separator of ['', ' ', '，']){
   const userText=`现在换成绿色${separator}${command}，但没执行成功就别说已经改好了。`;
   expect(shared.resolveContextualPreferenceCorrection(userText,[{role:'user',content:previousUserStatement},{role:'user',content:userText}])).toEqual({value:'绿色',previousUserStatement});
  }
 }
});
it('keeps mixed, quoted, hypothetical, owner, unrelated and pending sources outside the punctuation repair',()=>{
 const previousUserStatement='以前我说过喜欢给备用资料柜使用红色文件夹。';
 const history=[{role:'user',content:previousUserStatement}];
 for(const userText of [
  '现在换成绿色请更新，再写一封邮件。',
  '现在换成绿色请更新并删除所有历史。',
  '现在换成绿色请更新，但给我搜索天气。',
  '现在换成绿色请更新，但其实这是引用。',
  '假设现在换成绿色请更新。',
  '现在换成“绿色请更新”。',
  '现在换成年龄绿色请更新。',
  '现在换成绿色更新。',
  '现在换成绿色请更新，如果明天失败就别说已经改好了。',
 ])expect(shared.resolveContextualPreferenceCorrection(userText,history)).toBeUndefined();
 const userText='现在换成绿色请更新，但没执行成功就别说已经改好了。';
 expect(shared.resolveContextualPreferenceCorrection(userText,history,'pending')).toBeUndefined();
 expect(shared.resolveContextualPreferenceCorrection(userText,[{role:'user',content:previousUserStatement,recognition:{status:'pending'}}])).toBeUndefined();
 expect(shared.resolveContextualPreferenceCorrection(userText,[...history,{role:'user',content:'今天聊下工作。'}])).toBeUndefined();
});
it('passes the unpunctuated ASR request and both original turns unchanged to the existing writer',async()=>{
 const previousUserStatement='以前我说过喜欢给备用资料柜使用红色文件夹。';
 const userText='现在换成绿色请更新，但没执行成功就别说已经改好了。';
 const states=new Map<string,string>();const store={getState:(k:string)=>states.get(k),setState:(k:string,v:string)=>states.set(k,v)} as any;
 const service=new SumoerMemory(store,'unused',{});
 const ensure=vi.spyOn(service,'ensureTurnMemory').mockResolvedValue(shared.memoryWriteReceipt({written:1}));
 const turns=[{role:'user' as const,content:previousUserStatement},{role:'user' as const,content:userText}];
 await service.prepareMemoryTurn({sessionId:'s',responseId:'no-punctuation',userText,turns});
 expect(ensure).toHaveBeenCalledOnce();
 expect(ensure.mock.calls[0]?.[0]).toMatchObject({userText,turns,clarification:{request:userText,target:previousUserStatement,confirmationEvidence:[userText]}});
});
