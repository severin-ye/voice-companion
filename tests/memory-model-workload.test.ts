import {afterEach,expect,it,vi} from 'vitest';
import {completeChat} from '../server/chat.js';
afterEach(()=>vi.unstubAllGlobals());
it('internal memory JSON does not enter companion or local-clock routing',async()=>{
 let sent:any;
 vi.stubGlobal('fetch',vi.fn(async(_url:any,init:any)=>{sent=JSON.parse(init.body);return new Response(JSON.stringify({choices:[{message:{content:'[]'},finish_reason:'stop'}]}),{status:200});}));
 const result=await completeChat({requested:'deepseek',workload:'memory',system:'仅输出记忆JSON数组。',user:'现在几点？',env:{DEEPSEEK_API_KEY:'synthetic-test-key'},webSearch:false} as any);
 expect(result).toMatchObject({provider:'deepseek',text:'[]'});
 expect(sent.messages).toEqual([{role:'system',content:'仅输出记忆JSON数组。'},{role:'user',content:'现在几点？'}]);
 expect(sent.tools).toBeUndefined();
});

it.each(['low','high'] as const)('source verification cannot enable thinking with legacy %s reasoning input',async(memoryReasoning)=>{
 let sent:any;vi.stubGlobal('fetch',vi.fn(async(_url:any,init:any)=>{sent=JSON.parse(init.body);return new Response(JSON.stringify({choices:[{message:{content:'{}'},finish_reason:'stop'}]}),{status:200});}));
 await completeChat({requested:'deepseek',workload:'memory',memoryReasoning,system:'独立核验原话',user:'synthetic',env:{DEEPSEEK_API_KEY:'synthetic-test-key'},webSearch:false});
 expect(sent.thinking).toEqual({type:'disabled'});expect(sent.reasoning_effort).toBeUndefined();expect(sent.tools).toBeUndefined();expect(sent.temperature).toBe(0.1);
});
