import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentBudget } from "../server/agent/budget.js";
import { runAgent, normalizeModelStep, type ModelStep } from "../server/agent/loop.js";
import { ToolRegistry, type ToolCall, type ToolResult } from "../server/agent/tool-registry.js";
const call = (name: string, id = name, args = "{}"): ToolCall => ({ id, type: "function", function: { name, arguments: args } });
afterEach(() => vi.useRealTimers());
it("normalizes only complete registered model tool markup through the same schema",async()=>{
 const execute=vi.fn(async()=>({status:'ok' as const})); const tools=new ToolRegistry([{name:'search_web',description:'search',input:z.object({query:z.string(),current:z.boolean()}).strict(),execute}]);
 const content='<tool_call><function=search_web><parameter=query>示例产品发布</parameter><parameter=current>True</parameter></function></tool_call>';
 const result=normalizeModelStep({content},tools.definitions()); expect(result.tool_calls).toHaveLength(1);
 await tools.call(result.tool_calls![0],new AbortController().signal); expect(execute.mock.calls).toHaveLength(1);
 expect(normalizeModelStep({content:'引用 '+content},tools.definitions()).tool_calls).toBeUndefined();
 expect(normalizeModelStep({content},[]).tool_calls).toBeUndefined();
 expect(normalizeModelStep({content:content+content},tools.definitions()).tool_calls).toHaveLength(2);
 expect(normalizeModelStep({content:content.repeat(5)},tools.definitions()).tool_calls).toBeUndefined();
 const invalid=normalizeModelStep({content:content.replace('current>True','current>maybe')},tools.definitions());
 expect(await tools.call(invalid.tool_calls![0],new AbortController().signal)).toMatchObject({status:'error',error:expect.stringContaining('current')});
 expect(execute).toHaveBeenCalledTimes(1);
});
it("counts invalid arguments and concurrent failed retries against shared limits", async () => {
 const budget = new AgentBudget(); const pageBudget = new AgentBudget();
 const search = vi.fn(async () => { throw new Error("offline"); });
 const page = vi.fn(async () => ({ status: "empty" as const }));
 const tools = new ToolRegistry([{name:"search_web",description:"search",input:z.object({query:z.string()}),execute:search},{name:"read_page",description:"page",input:z.object({}),execute:page}]);
 try {
  expect(await tools.call(call("search_web"),budget.signal,budget)).toMatchObject({status:"error"});
  const results = await Promise.all(Array.from({length:8},(_,i)=>tools.call(call("search_web",String(i),'{"query":"retry"}'),budget.signal,budget)));
  await Promise.all(Array.from({length:8},(_,i)=>tools.call(call("read_page",String(i)),pageBudget.signal,pageBudget)));
  expect(search).toHaveBeenCalledTimes(2); expect(results.filter(r=>r.status==="unavailable")).toHaveLength(6); expect(page).toHaveBeenCalledTimes(4);
 } finally {budget.dispose();pageBudget.dispose();}
});
it("stops an uncooperative tool at 30 seconds without late completion", async () => {
 vi.useFakeTimers(); const budget=new AgentBudget(); let finish!:(r:ToolResult)=>void; const events=vi.fn();
 const tools=new ToolRegistry([{name:"search_web",description:"search",input:z.object({}),execute:()=>new Promise<ToolResult>(resolve=>{finish=resolve;})}],events);
 const model=vi.fn().mockResolvedValueOnce({tool_calls:[call("search_web")]}).mockResolvedValueOnce({content:"无法确认。"});
 const result=runAgent({messages:[],tools,model,signal:budget.signal,budget});
 await vi.advanceTimersByTimeAsync(30_000); expect(await result).toBe("无法确认。"); expect(model.mock.calls[1][1]).toEqual([]); expect(budget.remainingMs()).toBe(30_000);
 finish({status:"ok",data:"late"}); await vi.advanceTimersByTimeAsync(0); expect(events.mock.calls.map(([e])=>e.state)).toEqual(["started","cancelled"]); budget.dispose();
});
it("rejects late model tool requests after retrieval ends without discarding an in-flight model response",async()=>{
 vi.useFakeTimers(); const budget=new AgentBudget(); let finish!:(r:ModelStep)=>void;
 const execute=vi.fn(async()=>({status:"ok" as const})); const tools=new ToolRegistry([{name:"search_web",description:"search",input:z.object({}),execute}]);
 const model=vi.fn().mockImplementationOnce(()=>new Promise<ModelStep>(resolve=>{finish=resolve;})).mockResolvedValueOnce({content:"无法确认。"});
 const result=runAgent({messages:[],tools,model,signal:budget.signal,budget}); await vi.advanceTimersByTimeAsync(31_000);
 finish({tool_calls:[call("search_web")]}); await vi.advanceTimersByTimeAsync(0); expect(await result).toBe("无法确认。");expect(execute).not.toHaveBeenCalled(); budget.dispose();
});
it("ends an uncooperative review at the shared 60-second deadline",async()=>{
 vi.useFakeTimers(); const budget=new AgentBudget(); const result=runAgent({messages:[],tools:new ToolRegistry([]),model:async()=>({content:"draft"}),signal:budget.signal,budget,review:()=>new Promise(()=>{})});
 const rejected=expect(result).rejects.toMatchObject({name:"TimeoutError"}); await vi.advanceTimersByTimeAsync(60_000); await rejected; budget.dispose();
});
it.each(["model","review"])("honors external cancellation in %s",async phase=>{
 vi.useFakeTimers(); const external=new AbortController(); const budget=new AgentBudget(); const never=()=>new Promise<never>(()=>{});
 const result=runAgent({messages:[],tools:new ToolRegistry([]),budget,signal:external.signal,model:phase==="model"?never:async()=>({content:"draft"}),review:phase==="review"?never:undefined});
 const rejected=expect(result).rejects.toMatchObject({name:"AbortError"}); await vi.advanceTimersByTimeAsync(0); external.abort(); await rejected; budget.dispose();
});
it.each([false,true])("ends retrieval on progress reports (sufficient=%s)",async sufficient=>{
 const budget=new AgentBudget(); const execute=vi.fn(async()=>{budget.reportEvidence({addedInformation:sufficient,sufficient});return {status:"ok" as const};});
 const tools=new ToolRegistry([{name:"search_web",description:"search",input:z.object({}),execute}]); let requests=0;
 try {expect(await runAgent({messages:[],tools,budget,signal:budget.signal,model:async(_messages,definitions)=>definitions.length?{tool_calls:[call("search_web",String(++requests))]}:{content:"结束"}})).toBe("结束");expect(execute).toHaveBeenCalledTimes(sufficient?1:2);}finally{budget.dispose();}
});
it("clamps oversized model-step requests",async()=>{
 const model=vi.fn(async()=>({tool_calls:[call("unknown")]})); expect(await runAgent({messages:[],tools:new ToolRegistry([]),model,signal:new AbortController().signal,maxSteps:1000})).toContain("处理上限"); expect(model).toHaveBeenCalledTimes(8);
});

