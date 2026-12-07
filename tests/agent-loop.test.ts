import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runAgent } from "../server/agent/loop.js";
import { ToolRegistry } from "../server/agent/tool-registry.js";

describe("Agent capability contract", () => {
  it("returns actual results to the model, permits a refined query, and never emits a tool preamble as the answer", async () => {
    const queries: string[] = [];
    const tools = new ToolRegistry([{ name: "search_web", description: "search", input: z.object({ query: z.string() }).strict(), execute: async ({ query }) => {
      queries.push(query); return { status: queries.length === 1 ? "empty" : "ok", data: queries.length === 1 ? [] : ["official evidence"] };
    } }]);
    const model = vi.fn().mockResolvedValueOnce({ content: "我去查", tool_calls: [{ id: "a", type: "function", function: { name: "search_web", arguments: '{"query":"first"}' } }] })
      .mockResolvedValueOnce({ tool_calls: [{ id: "b", type: "function", function: { name: "search_web", arguments: '{"query":"refined official"}' } }] })
      .mockResolvedValueOnce({ content: "依据官方资料回答" });
    expect(await runAgent({ messages: [], tools, model, signal: new AbortController().signal })).toBe("依据官方资料回答");
    expect(queries).toEqual(["first", "refined official"]);
    expect(model.mock.calls[2][0].filter((m: any) => m.role === "tool").map((m: any) => JSON.parse(m.content).status)).toEqual(["empty", "ok"]);
  });
  it("rejects invalid arguments before side effects and suppresses late results after cancellation", async () => {
    const controller = new AbortController();
    const execute = vi.fn(async () => { controller.abort(); return { status: "ok" as const }; });
    const tools = new ToolRegistry([{ name: "memory", description: "memory", input: z.object({ query: z.string() }).strict(), execute }]);
    expect(await tools.call({ id: "bad", type: "function", function: { name: "memory", arguments: '{}' } }, controller.signal)).toMatchObject({ status: "error" });
    expect(execute).not.toHaveBeenCalled();
    await expect(tools.call({ id: "ok", type: "function", function: { name: "memory", arguments: '{"query":"x"}' } }, controller.signal)).rejects.toThrow();
  });
  it("bounds a model that keeps requesting tools", async () => {
    const tools = new ToolRegistry([]);
    const model = vi.fn(async () => ({ tool_calls: [{ id: "a", type: "function" as const, function: { name: "unknown", arguments: '{}' } }] }));
    expect(await runAgent({ messages: [], tools, model, signal: new AbortController().signal, maxSteps: 2 })).toContain("处理上限");
    expect(model).toHaveBeenCalledTimes(2);
  });
});

it('reserves an answer step after retrieval instead of discarding collected evidence',async()=>{
 const tools=new ToolRegistry([{name:'search',description:'search',input:z.object({}),execute:async()=>({status:'ok',data:'retrieved fact'})}]);
 const model=vi.fn().mockResolvedValueOnce({tool_calls:[{id:'a',type:'function',function:{name:'search',arguments:'{}'}}]}).mockResolvedValueOnce({content:'retrieved fact'});
 expect(await runAgent({messages:[],tools,model,signal:new AbortController().signal,maxSteps:3})).toBe('retrieved fact');
 expect(model.mock.calls[1][1]).toEqual([]);
 expect(model.mock.calls[1][0].some((m:any)=>m.role==='tool'&&m.content.includes('retrieved fact'))).toBe(true);
});

it('does not present textual tool markup as an executed tool or final answer',async()=>{
 const model=vi.fn().mockResolvedValueOnce({content:'<tool_call><function=search_web></function></tool_call>'}).mockResolvedValueOnce({content:'当前无法查询。'});
 expect(await runAgent({messages:[],tools:new ToolRegistry([]),model,signal:new AbortController().signal})).toBe('当前无法查询。');
});
