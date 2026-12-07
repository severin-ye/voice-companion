import {afterEach,expect,it,vi} from 'vitest';
import {ArkMultimodalEmbeddings,requestEmbeddingIpv4} from '../server/ark-embedder.js';
import {request} from 'node:https';
import {EventEmitter} from 'node:events';
vi.mock('node:https',()=>({request:vi.fn()}));
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
const embedding=()=>new ArkMultimodalEmbeddings('synthetic-key','synthetic-model',undefined,(url,input)=>fetch(url,input));
const ok=()=>Response.json({data:{embedding:[0.1,0.2]}});
const network=()=>new TypeError('fetch failed',{cause:{code:'ETIMEDOUT'}});
it('recovers one transient connection failure without losing a valid embedding',async()=>{
 const fetcher=vi.fn().mockRejectedValueOnce(network()).mockResolvedValueOnce(ok());vi.stubGlobal('fetch',fetcher);
 expect(await embedding().embedQuery('合成验收')).toEqual([0.1,0.2]);expect(fetcher).toHaveBeenCalledTimes(2);
});
it('stops after a single recovery attempt and preserves the failure',async()=>{
 const fetcher=vi.fn().mockRejectedValue(network());vi.stubGlobal('fetch',fetcher);
 await expect(embedding().embedQuery('合成验收')).rejects.toThrow('fetch failed');expect(fetcher).toHaveBeenCalledTimes(2);
});
it.each([401,402,429,503])('never retries an actual HTTP %s response',async status=>{
 const fetcher=vi.fn(async()=>Response.json({error:{message:'provided failure'}},{status}));vi.stubGlobal('fetch',fetcher);
 await expect(embedding().embedQuery('合成验收')).rejects.toThrow(String(status));expect(fetcher).toHaveBeenCalledTimes(1);
});
it('does not retry malformed provider data or multiply a successful call',async()=>{
 const fetcher=vi.fn().mockResolvedValueOnce(ok()).mockResolvedValueOnce(Response.json({data:{}}));vi.stubGlobal('fetch',fetcher);
 expect(await embedding().embedQuery('合成验收')).toHaveLength(2);await expect(embedding().embedQuery('另一个样本')).rejects.toThrow('没有向量');expect(fetcher).toHaveBeenCalledTimes(2);
});
it('keeps recovery inside the original twelve-second deadline',async()=>{
 const deadlines:number[]=[];vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>{deadlines.push(ms);return new AbortController().signal;});
 vi.spyOn(Date,'now').mockReturnValueOnce(0).mockReturnValue(6001);
 const fetcher=vi.fn().mockRejectedValueOnce(network()).mockResolvedValueOnce(ok());vi.stubGlobal('fetch',fetcher);
 await embedding().embedQuery('合成验收');expect(deadlines).toHaveLength(2);expect(deadlines[0]+deadlines[1]).toBeLessThanOrEqual(12000);
});
it('the recovery transport preserves the HTTPS origin, method and body while selecting IPv4',async()=>{
 const req=new EventEmitter() as EventEmitter & {end:ReturnType<typeof vi.fn>;destroy:ReturnType<typeof vi.fn>};
 req.end=vi.fn();req.destroy=vi.fn();let response:(value:unknown)=>void=()=>{};
 vi.mocked(request).mockImplementation(((url:unknown,options:unknown,callback:(value:unknown)=>void)=>{response=callback;return req;}) as any);
 const signal=new AbortController().signal,pending=requestEmbeddingIpv4('https://example.invalid/embeddings',{method:'POST',headers:{'Content-Type':'application/json'},body:'{"input":"合成"}',signal});
 expect(vi.mocked(request).mock.calls[0][0]).toBe('https://example.invalid/embeddings');expect(vi.mocked(request).mock.calls[0][1]).toMatchObject({family:4,agent:false,signal,method:'POST'});expect(req.end).toHaveBeenCalledWith('{"input":"合成"}');
 const res=Object.assign(new EventEmitter(),{statusCode:200,headers:{'content-type':'application/json'}});response(res);res.emit('data',Buffer.from('{"data":{"embedding":[1,2]}}'));res.emit('end');expect(await(await pending).json()).toEqual({data:{embedding:[1,2]}});
});
