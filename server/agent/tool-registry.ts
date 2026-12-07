import { promptText } from "../../shared/prompt-runtime.js";
import { z } from "zod";
import { raceAbort, type AgentBudget } from "./budget.js";

export type ToolResult = { status: "ok" | "empty" | "unavailable" | "error"; data?: unknown; error?: string };
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type ToolEvent = { callId: string; name: string; state: "started" | "completed" | "failed" | "cancelled"; status?: ToolResult["status"] };
export type AgentTool = {
  name: string;
  description: string;
  input: z.ZodType;
  execute: (input: any, signal: AbortSignal) => Promise<ToolResult>;
};

/** The same capability contract is used by the model adapter and direct module tests. */
export class ToolRegistry {
  private readonly tools: Map<string, AgentTool>;
  constructor(tools: AgentTool[], private readonly onEvent?: (event: ToolEvent) => void) {
    this.tools = new Map(tools.map(tool => [tool.name, tool]));
    if (this.tools.size !== tools.length) throw new Error("重复的工具名称");
  }
  definitions() {
    return [...this.tools.values()].map(tool => ({ type: "function" as const, function: {
      name: tool.name, description: tool.description, parameters: z.toJSONSchema(tool.input),
    } }));
  }
  async call(call: ToolCall, signal: AbortSignal, budget?: AgentBudget, reportFailure = true): Promise<ToolResult> {
    if (budget) signal = AbortSignal.any([signal, budget.retrievalSignal]);
    signal.throwIfAborted();
    if (budget && !budget.takeTool(call.function.name)) return { status: "unavailable", error: promptText("agent.tool-budget-ended") };
    const tool = this.tools.get(call.function.name);
    if (!tool) return { status: "error", error: "未知或未授权工具" };
    let input: unknown;
    try {
      if (call.function.arguments.length > 16_000) throw new Error("参数过长");
      input = tool.input.parse(JSON.parse(call.function.arguments));
    } catch (error) { return { status: "error", error: `工具参数无效：${error instanceof z.ZodError ? error.issues.map(issue => `${issue.path.join(".") || "参数"}: ${issue.message}`).join("; ").slice(0, 400) : "参数必须为符合定义的JSON"}` }; }
    this.onEvent?.({ callId: call.id, name: tool.name, state: "started" });
    try {
      const result = await raceAbort(activeSignal => tool.execute(input, activeSignal), signal);
      signal.throwIfAborted();
      if (reportFailure && (result.status === "error" || result.status === "unavailable")) budget?.reportEvidence({ addedInformation: false });
      this.onEvent?.({ callId: call.id, name: tool.name, state: result.status === "error" || result.status === "unavailable" ? "failed" : "completed", status: result.status });
      return result;
    } catch (error) {
      this.onEvent?.({ callId: call.id, name: tool.name, state: signal.aborted ? "cancelled" : "failed" });
      signal.throwIfAborted();
      if (reportFailure) budget?.reportEvidence({ addedInformation: false });
      return { status: "error", error: error instanceof Error ? error.message : "工具执行失败" };
    }
  }
}
