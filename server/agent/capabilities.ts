import { promptText } from "../../shared/prompt-runtime.js";
import { z } from 'zod';
import { searchOfficial, fetchOfficial, DeepSeekToolError, type OfficialSource } from '../deepseek-tools.js';
import type { AgentTool, ToolResult } from './tool-registry.js';
import type { SearchFailure } from '../../shared/chat-events.js';
export type AgentCapabilities = {
    queryMemory?: (query: string, topK: number, signal: AbortSignal) => Promise<ToolResult>;
    greeting?: boolean;
};
export function createCapabilities(input: {
    env: NodeJS.ProcessEnv;
    capabilities: AgentCapabilities;
    webSearch?: boolean;
    sources: OfficialSource[];
    onSearch: (query: string, count: number, durationMs: number, failure?: SearchFailure) => void;
    onPage: () => void;
}): AgentTool[] {
    if (input.capabilities.greeting)
        return [];
    const tools: AgentTool[] = [];
    const key = input.env.DEEPSEEK_API_KEY?.trim();
    if (input.webSearch === true && key)
        tools.push({
            name: 'search_web', description: promptText("agent.capabilities.01"),
            input: z.object({ query: z.string().trim().min(1).refine(value => Array.from(value).length <= 128, '最多128个Unicode字符'), count: z.number().int().min(1).max(50).optional() }).strict(),
            execute: async ({ query, count = 5 }, signal) => {
                const started = Date.now();
                try {
                    const results = await searchOfficial(key, query, count, signal);
                    signal.throwIfAborted();
                    for (const source of results) {
                        const old = input.sources.findIndex(item => item.url === source.url);
                        if (old >= 0)
                            input.sources[old] = source;
                        else
                            input.sources.push(source);
                    }
                    input.onSearch(query, results.length, Date.now() - started, results.length ? undefined : 'no_sources');
                    return { status: results.length ? 'ok' : 'empty', data: results };
                }
                catch (error) {
                    signal.throwIfAborted();
                    input.onSearch(query, 0, Date.now() - started, error instanceof DeepSeekToolError ? error.failure : error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'provider_error');
                    throw error;
                }
            },
        }, {
            name: 'read_page', description: promptText("agent.capabilities.02"),
            input: z.object({ url: z.string().url().max(8192) }).strict(),
            execute: async ({ url }, signal) => {
                const source = input.sources.find(item => item.url === url);
                if (!source)
                    return { status: 'error', error: '只能读取本轮官方搜索实际返回的URL，请先搜索' };
                const page = await fetchOfficial(key, url, signal);
                signal.throwIfAborted();
                input.onPage();
                if (page.content) {
                    source.title = page.title;
                    source.content = page.content;
                }
                return { status: page.content ? 'ok' : 'empty', data: page };
            },
        });
    if (input.capabilities.queryMemory)
        tools.push({
            name: 'query_memory', description: promptText("agent.capabilities.03"),
            input: z.object({ query: z.string().trim().min(1).max(500), topK: z.number().int().min(1).max(12) }).strict(),
            execute: ({ query, topK }, signal) => input.capabilities.queryMemory!(query, topK, signal),
        });
    return tools;
}
