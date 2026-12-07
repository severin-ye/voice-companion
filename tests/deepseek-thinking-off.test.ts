import {afterEach,expect,it,vi} from 'vitest';
import {deepseekJson,streamDeepseekAnswer} from '../server/deepseek-tools.js';
afterEach(()=>vi.unstubAllGlobals());
it.each([undefined,{type:'enabled'},{type:'disabled'}])('forces thinking off at the JSON request boundary (%j)',async(thinking)=>{
 let sent:any;
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{sent=JSON.parse(init!.body as string);return Response.json({choices:[{message:{content:'ok'}}]});}));
 const body={model:'deepseek-flash',thinking,reasoning_effort:'high',messages:[]};
 await deepseekJson('https://api.deepseek.com/chat/completions','test',body,AbortSignal.timeout(1000));
 expect(sent.thinking).toEqual({type:'disabled'});expect(sent.reasoning_effort).toBeUndefined();
 expect(body.reasoning_effort).toBe('high');
});
it('forces thinking off for streaming requests as well',async()=>{
 let sent:any;const delta=vi.fn();
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{sent=JSON.parse(init!.body as string);return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');}));
 await streamDeepseekAnswer('https://api.deepseek.com/chat/completions','test',{model:'deepseek-flash',thinking:{type:'enabled'},reasoning_effort:'high'},AbortSignal.timeout(1000),delta);
 expect(sent.thinking).toEqual({type:'disabled'});expect(sent.reasoning_effort).toBeUndefined();expect(sent.stream).toBe(true);expect(delta).toHaveBeenCalledWith('ok');
});
