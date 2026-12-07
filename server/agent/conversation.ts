import { promptText } from "../../shared/prompt-runtime.js";
import { assistantTurnToModelText } from '../../shared/assistant-content.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ChatInput, ChatResult } from '../chat.js';
import type { ProviderName } from '../../shared/provider.js';
import type { SearchResult } from '../../shared/chat-events.js';
import { appendLocalClockContext } from '../../shared/local-clock.js';
import { sanitizeAssistantText } from '../../shared/risk-output-filter.js';
import { isAssistantBelongingQuestion, isAssistantProfileQuestion, resolveProfileMemoryQuery } from '../../shared/memory-query-intent.js';
import { runAgent, normalizeModelStep, type AgentModel } from './loop.js';
import { AgentBudget } from './budget.js';
import { ToolRegistry } from './tool-registry.js';
import { createCapabilities } from './capabilities.js';
import type { OfficialSource } from '../deepseek-tools.js';
export async function runAgentConversation(input: ChatInput, _provider: Exclude<ProviderName, 'demo'>, model: AgentModel): Promise<ChatResult> {
    const budget = new AgentBudget(input.signal), operationId = input.searchOperationId || randomUUID();
    const sources: OfficialSource[] = [];
    let memoryExecuted = false;
    let memoryStatus: 'ok' | 'empty' | 'unavailable' | 'error' | undefined;
    const roleProfileQuestion = isAssistantProfileQuestion(input.user);
    // Clear requests for a past private detail cannot be satisfied by prose alone.
    const explicitMemoryRequest = /(?:还?记得|记不记得|记忆里|记忆中|以前.{0,20}(?:说|告诉|提)|之前.{0,20}(?:说|告诉|提)|上次.{0,20}(?:说|告诉|提))/u.test(input.user)
        && /(?:我|我们|我的|咱们)/u.test(input.user);
    const privateDetailQuestion = /(?:我|我们|我的).{0,24}(?:哪所|哪个|什么|哪里|多少|怎么|何时|几)/u.test(input.user)
        || /(?:我|我的).{0,24}(?:学校|大学|母校|书稿|运动|偏好|约定|计划).{0,12}(?:吗|？|\?)/u.test(input.user);
    const search: SearchResult = { retrievalProvider: 'deepseek', requested: false, started: false, toolUsage: 0, pageUsage: 0, sources: [], attempts: [], durationMs: 0 };
    const tools = new ToolRegistry(createCapabilities({
        env: input.env, capabilities: { ...input.agent, ...(input.agent?.queryMemory ? {queryMemory: async (query:string,topK:number,signal:AbortSignal) => {
            try { const result=await input.agent!.queryMemory!(resolveProfileMemoryQuery(input.user,query),topK,signal); memoryStatus=result.status; return result; }
            catch(error) { memoryStatus='error'; throw error; }
        }} : {}) }, webSearch: input.webSearch, sources,
        onSearch: (query, count, durationMs, failure) => {
            search.query = query;
            search.toolUsage++;
            search.durationMs! += durationMs;
            search.failure = failure;
            search.attempts!.push({ query, durationMs, toolUsage: 1, sourceCount: count, ...(failure ? { failure } : {}) });
        }, onPage: () => { search.pageUsage++; },
    }), event => {
        if (event.name === 'query_memory' && event.state === 'started') memoryExecuted = true;
        if (event.state === 'started' && (event.name === 'search_web' || event.name === 'read_page')) {
            search.requested = true;
            search.started = true;
            input.onSearchPhase?.(event.name === 'search_web' ? 'search_quick' : 'search_read', operationId);
        }
    });
    const instructions = [buildAgentInstructions(input.webSearch === true),
      ...(isAssistantBelongingQuestion(input.user) ? [promptText('agent.memory-belongings')] : []),
    ].join('\n');
    // A final prose candidate is not evidence that the requested action happened.
    // Ask for a typed semantic decision once, using public conversational context;
    // never infer execution from keywords or speak this unverified candidate.
    let obligationChecked = false;
    let memoryObligationChecked = false;
    const obligationSchema = z.discriminatedUnion('action', [
        z.object({ action: z.literal('answer'), query: z.string().optional() }).strict(),
        z.object({ action: z.literal('search'), query: z.string().trim().min(1).max(128) }).strict(),
    ]);
    const memorySchema = z.object({ required: z.boolean(), query: z.string().trim().min(1).max(500).optional() }).strict();
    const combinedSchema = z.object({ memory: memorySchema, search: obligationSchema }).strict();
    // Preserve every selected semantic turn, but do not pay to serialize storage IDs,
    // timestamps, source receipts or duplicate playback prefixes on each check.
    const decisionHistory = (input.history || []).map(turn => {
        const context = turn as typeof turn & { playback?: Parameters<typeof assistantTurnToModelText>[2]; recognition?: {status: string} };
        const projected = turn.content.includes('[用户在此打断；') || turn.content.startsWith('[回答被打断；已播前缀估计：');
        const content = context.playback && !projected ? assistantTurnToModelText(turn.content, undefined, context.playback) : turn.content;
        return {role: turn.role, content: context.recognition?.status === 'pending' ? `[语音识别待核，不能视为已确认原话]\n${content}` : content};
    });
    const decide = async <T extends z.ZodType>(name: string, instruction: string, description: string, schema: T, candidate: string, signal: AbortSignal): Promise<z.infer<T>> => {
        const decision = await model([
            {role: 'system', content: instruction},
            {role: 'user', content: JSON.stringify({history: decisionHistory, currentRequest: input.user, candidate})},
        ], [{type:'function', function:{name, description, parameters:{type:'object', ...z.toJSONSchema(schema)}}}], signal);
        signal.throwIfAborted();
        const calls = decision.tool_calls || [];
        if (calls.length !== 1 || calls[0].function.name !== name) throw new Error('执行检查没有返回有效决策，本次尚未完成取证');
        try { return schema.parse(JSON.parse(calls[0].function.arguments)); }
        catch { throw new Error('执行检查返回无效计划，本次尚未完成取证'); }
    };
    const recall = (query: string, definitions: Parameters<AgentModel>[1]) => definitions.some(tool => tool.function.name === 'query_memory')
        ? {tool_calls:[{id:randomUUID(),type:'function' as const,function:{name:'query_memory',arguments:JSON.stringify({query:query.slice(0,500),topK:8})}}]}
        : {content:'这次尚未执行记忆查询，当前工具或取证预算不可用，不能确认过去的记录。'};
    const guardedModel: AgentModel = async (messages, definitions, signal) => {
        const result = normalizeModelStep(await model(messages, definitions, signal), definitions);
        if (result.tool_calls?.length || !result.content?.trim() || input.agent?.greeting) return result;
        const needsMemoryCheck = !memoryExecuted && input.agent?.queryMemory && !memoryObligationChecked && (explicitMemoryRequest || roleProfileQuestion || privateDetailQuestion || Boolean(input.history?.length) || /(?:查|查询|检索|搜).{0,8}(?:记忆|过去的记录)|(?:不记得|没有[^。！？]{0,12}记忆)/u.test(result.content));
        let searchPlan: z.infer<typeof obligationSchema> | undefined;
        if (needsMemoryCheck) {
            memoryObligationChecked = true;
            if (explicitMemoryRequest || roleProfileQuestion) return recall(input.user, definitions);
            let memoryPlan: z.infer<typeof memorySchema>;
            if (!search.started && !obligationChecked && input.webSearch === true) {
                // Read the existing editable prompts on every call: custom legacy
                // policy text remains effective. Only adapt their output protocol.
                const instruction = [promptText('agent.conversation.03'), promptText('agent.conversation.06'),
                    '本次将上述两个独立判断合并，只调用resolve_conversation_obligations一次（替代上述单独函数名）。memory字段遵守记忆判断规则，search字段遵守公开搜索规则；即使需要记忆也须独立判断搜索。禁止将私人历史、记忆或人设写入公开query。'].join('\n');
                const plan = await decide('resolve_conversation_obligations', instruction,
                    `${promptText('agent.conversation.04')}\n${promptText('agent.conversation.07')}`, combinedSchema, result.content, signal);
                memoryPlan = plan.memory;
                searchPlan = plan.search;
                // Recall changes the candidate. Recheck search against that new
                // candidate once, before any promise can reach speech output.
                if (!memoryPlan.required) obligationChecked = true;
            } else {
                memoryPlan = await decide('resolve_memory_obligation', promptText('agent.conversation.03'), promptText('agent.conversation.04'), memorySchema, result.content, signal);
            }
            if (memoryPlan.required) return recall(memoryPlan.query || input.user, definitions);
        }
        if (memoryExecuted && memoryStatus && memoryStatus !== 'ok') return {content:memoryStatus==='empty' ? '这次已经查询记忆，没有找到匹配的记录；这不代表你以前没有说过。' : '这次记忆查询未能成功，暂时不能核对过去的记录。'};
        if (!searchPlan) {
            if (search.started || obligationChecked || input.webSearch !== true) return result;
            obligationChecked = true;
            searchPlan = await decide('resolve_search_obligation', promptText('agent.conversation.06'), promptText('agent.conversation.07'), obligationSchema, result.content, signal);
        }
        if (searchPlan.action === 'search' && !definitions.some(tool => tool.function.name === 'search_web')) return {content:'这次搜索尚未执行，当前工具或取证预算不可用，我不能确认查询结果。'};
        return searchPlan.action === 'answer' ? result : {tool_calls:[{id:randomUUID(),type:'function',function:{name:'search_web',arguments:JSON.stringify({query:searchPlan.query})}}]};
    };
    try {
        let text = await runAgent({ budget, signal: budget.signal, tools, model: guardedModel, messages: [
                { role: 'system', content: appendLocalClockContext(`${input.system}\n\n${instructions}`) },
                ...(input.history?.length ? [{ role: 'user' as const, content: promptText("agent.conversation.09", { "JSON_stringify_input_history": JSON.stringify(input.history) }) }] : []),
                { role: 'user', content: input.user },
            ] });
        input.signal?.throwIfAborted();
        search.sources = sources.map(({ title, url }) => ({ title, url }));
        if (search.started && !sources.length)
            text = search.failure === 'authentication' ? '用户，DeepSeek 官方搜索认证失败，这次没有取得资料。' : search.failure === 'insufficient_balance' ? '用户，DeepSeek 官方搜索余额不足，这次没有取得资料。' : search.failure === 'rate_limited' ? '用户，DeepSeek 官方搜索暂时限流，这次没有取得资料。' : search.failure === 'timeout' ? '用户，DeepSeek 官方搜索超时，这次没有取得资料。' : '用户，这次官方搜索没有取得可用来源，我还不能确认。';
        return { provider: 'deepseek', text: sanitizeAssistantText(text), sources: search.sources, ...(search.started ? { search, webSearchUsage: { toolUsage: search.toolUsage, pageUsage: search.pageUsage } } : {}) };
    }
    finally {
        if (search.started) {
            if (input.signal?.aborted)
                search.failure = 'cancelled';
            search.sources = sources.map(({ title, url }) => ({ title, url }));
            input.onSearchPhase?.('search_complete', operationId);
            input.onSearchResult?.(search);
        }
        budget.dispose();
    }
}

export function buildAgentInstructions(webSearch: boolean): string {
  return [
        promptText("agent.instructions.base"),
        webSearch ? promptText("agent.conversation.01") : promptText("agent.conversation.02"),
        promptText("agent.instructions.evidence"),
        promptText("agent.instructions.budget"),
    ].join('\n');
}
