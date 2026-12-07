import {afterEach,expect,it,vi} from 'vitest';
import {completeChat} from '../server/chat.js';
import {currentPreferenceCorrection} from '../server/agent/preflight.js';
const history=[{role:'user' as const,content:'以前我说过喜欢红色文件夹。'}];
const user='现在换成绿色；请更新，但没执行成功就别说已经改好了。';
afterEach(()=>vi.unstubAllGlobals());
it('acknowledges the authoritative current correction without inferring storage or consulting retrieval',async()=>{
 const fetch=vi.fn(()=>{throw Error('unexpected model call');}),queryMemory=vi.fn();vi.stubGlobal('fetch',fetch);
 const result=await completeChat({requested:'deepseek',system:'既有人设',user,history,groundedReply:true,retrievalMode:'preflight',env:{DEEPSEEK_API_KEY:'fixture'},agent:{queryMemory}});
 expect(result.text).toContain('绿色');expect(result.text).toContain('尚未确认');expect(result.text).not.toMatch(/无法更新|不能更新|没有旧/);expect(fetch).not.toHaveBeenCalled();expect(queryMemory).not.toHaveBeenCalled();
 expect(history[0].content).toBe('以前我说过喜欢红色文件夹。');
});
it('keeps actual failed or successful executor feedback authoritative',()=>{
 for(const memoryFeedback of ['这次保存失败。','本次已写入一条偏好。'])expect(currentPreferenceCorrection({user,history,memoryFeedback})).toContain(memoryFeedback);
});
it('does not acknowledge a current pending recognition or cross an intervening user topic',()=>{
 expect(currentPreferenceCorrection({user,history,currentUserSourceStatus:'pending'})).toBeUndefined();
 expect(currentPreferenceCorrection({user,history:[...history,{role:'user',content:'明天去哪里？'}]})).toBeUndefined();
});
it.each([
 '现在换成绿色；请更新，然后查一下附近邮局。',
 '翻译：现在换成绿色；请更新。',
 '现在换成二十岁；请更新。',
 '现在换成新的亲密设定；请更新。',
])('does not swallow mixed, quoted or protected-setting requests: %s',user=>{
 expect(currentPreferenceCorrection({user,history})).toBeUndefined();
});
it.each([
 {history:[{role:'assistant' as const,content:history[0].content}]},
 {history:[{role:'user' as const,content:'[语音识别待核，不能视为已确认原话]\n'+history[0].content}]},
 {history:[{role:'user' as const,content:'假设我喜欢红色文件夹。'}]},
])('does not promote assistant, pending or hypothetical preferences',({history})=>{
 expect(currentPreferenceCorrection({user,history})).toBeUndefined();
});
