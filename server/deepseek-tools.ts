import { usageErrorCode, startUsageCall, withUsageContext, type UsageCallResult } from './usage.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { SearchFailure } from '../shared/chat-events.js';
export class DeepSeekToolError extends Error {
    constructor(public readonly failure: SearchFailure, message: string) { super(message); }
}
/** The cloud request runs on the computer, independently of phone pairing. */
async function deepseekRequest(url: string, options: RequestInit, signal: AbortSignal): Promise<Response> {
    try {
        return await fetch(url, { ...options, signal });
    } catch (cause) {
        signal.throwIfAborted();
        const code = cause && typeof cause === 'object' && 'cause' in cause
            ? (cause.cause as { code?: string } | undefined)?.code : undefined;
        const timeout = code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT';
        const dns = code === 'ENOTFOUND' || code === 'EAI_AGAIN';
        const error = new DeepSeekToolError(timeout ? 'timeout' : 'upstream_error',
            timeout ? '电脑连接 DeepSeek 超时，请检查电脑网络后重试' : dns
                ? '电脑无法解析 DeepSeek 服务地址，请检查电脑网络后重试'
                : '电脑无法连接 DeepSeek，请检查电脑网络后重试');
        error.cause = cause;
        throw error;
    }
}
async function streamDeepseekAnswerObserved(url: string, key: string, body: object, signal: AbortSignal, onDelta: (delta: string) => void, observed: UsageCallResult): Promise<string> {
    signal.throwIfAborted();
    const response = await deepseekRequest(url, { method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, stream: true, stream_options: { ...(body as any).stream_options, include_usage: true } }) }, signal);
    observeResponse(response, observed);
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`DeepSeek 流式请求失败（HTTP ${response.status}）`);
    }
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let pending = '', text = '', finished = false, outputStarted = false;
    try {
        while (!finished) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            pending += decoder.decode(value, { stream: !done });
            if (pending.length > 1000000)
                throw new Error('DeepSeek 流式数据超过上限');
            let newline: number;
            while ((newline = pending.indexOf('\n')) >= 0) {
                const line = pending.slice(0, newline).trim();
                pending = pending.slice(newline + 1);
                if (!line.startsWith('data:'))
                    continue;
                const data = line.slice(5).trim();
                if (data === '[DONE]') {
                    finished = true;
                    break;
                }
                if (!data)
                    continue;
                const payload = JSON.parse(data);
                observePayload(payload, observed);
                if (payload.error)
                    throw new Error('DeepSeek 流式返回错误');
                const choice = payload.choices?.[0];
                if (choice?.finish_reason === 'content_filter' || choice?.delta?.refusal)
                    throw new Error('DeepSeek 未能提供本次回答');
                if (choice?.delta?.tool_calls?.length)
                    throw new Error('最终回答包含未授权工具调用');
                const delta = choice?.delta?.content;
                if (typeof delta === 'string') {
                    text += delta;
                    if (text.length > 64000)
                        throw new Error('DeepSeek 回答超过大小上限');
                    if (!outputStarted) {
                        const opening = text.trimStart();
                        if (opening.startsWith('<tool_call>')) throw new Error('最终回答包含工具标记');
                        if (!opening || '<tool_call>'.startsWith(opening)) continue;
                        outputStarted = true;
                        onDelta(text);
                    } else onDelta(delta);
                }
            }
            if (done) {
                if (!finished)
                    throw new Error('DeepSeek 流式响应提前结束');
                break;
            }
        }
        signal.throwIfAborted();
        if (!outputStarted && text) {
            if (text.trimStart().startsWith('<tool')) throw new Error('最终回答包含不完整工具标记');
            onDelta(text);
        }
        return text;
    }
    finally {
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}
export function publicUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && value.length <= 8192;
    }
    catch {
        return false;
    }
}
/** Bounded reads and generic errors avoid exposing private context or upstream bodies. */
async function deepseekJsonObserved(url: string, key: string, body: unknown, signal: AbortSignal, observed: UsageCallResult, onToolArguments?: (delta:string,final?:boolean)=>void): Promise<any> {
    signal.throwIfAborted();
    const response = await deepseekRequest(url, { method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, signal);
    observeResponse(response, observed);
    signal.throwIfAborted();
    if (!response.ok) {
        await response.body?.cancel();
        const failure = response.status === 401 || response.status === 403 ? 'authentication' : response.status === 429 ? 'rate_limited' : response.status === 402 ? 'insufficient_balance' : 'provider_error';
        throw new DeepSeekToolError(failure, `DeepSeek 请求失败（HTTP ${response.status}）`);
    }
    if(onToolArguments&&response.headers.get('content-type')?.includes('text/event-stream'))
        return readToolStream(response,signal,observed,onToolArguments);
    const reader = response.body?.getReader();
    if (!reader)
        throw new DeepSeekToolError('provider_error', 'DeepSeek 返回空响应');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            if (size > 1000000)
                throw new DeepSeekToolError('provider_error', 'DeepSeek 响应超过大小上限');
            chunks.push(value);
        }
    }
    catch (error) {
        await reader.cancel().catch(() => { });
        throw error;
    }
    finally {
        reader.releaseLock();
    }
    signal.throwIfAborted();
    try {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        observePayload(payload, observed);
        return payload;
    }
    catch {
        throw new DeepSeekToolError('provider_error', 'DeepSeek 返回格式无效');
    }
}
/** Drain final usage even after a format error; never publish any later deltas. */
async function readToolStream(response:Response,signal:AbortSignal,observed:UsageCallResult,onArguments:(delta:string,final?:boolean)=>void) {
    const reader=response.body?.getReader();if(!reader)throw new Error('DeepSeek 返回空响应');
    const decoder=new TextDecoder('utf-8',{fatal:true});
    let pending='',args='',name='',type='',id='',sent=0,size=0,doneMarker=false,finish:string|undefined,failure:unknown;
    const reject=()=>{throw new Error('本次答复格式无效。');};
    const abort=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener('abort',abort,{once:true});
    const line=(line:string)=>{
        if(!line.startsWith('data:'))return;
        const data=line.slice(5).trim();if(!data)return;
        if(data==='[DONE]'){doneMarker=true;return;}
        let payload:any;try{payload=JSON.parse(data);}catch(error){failure??=error;return;}
        observePayload(payload,observed);
        if(failure)return;
        try {
            if(doneMarker||payload.error||!Array.isArray(payload.choices)||payload.choices.length>1)reject();
            const choice=payload.choices[0];if(!choice)return;
            if(choice.index!==undefined&&choice.index!==0)reject();
            const delta=choice.delta??{};
            if(delta.refusal||delta.content||delta.reasoning_content)reject();
            if(finish&&((delta.tool_calls?.length??0)>0||choice.finish_reason))reject();
            if(delta.tool_calls!==undefined){
                if(!Array.isArray(delta.tool_calls)||delta.tool_calls.length!==1)reject();
                const call=delta.tool_calls[0];if(call.index!==0)reject();
                if(call.id!==undefined){if(typeof call.id!=='string'||id&&call.id!==id)reject();id=call.id;}
                if(call.type!==undefined){if(call.type!=='function'||type&&call.type!==type)reject();type=call.type;}
                if(call.function?.name!==undefined){if(typeof call.function.name!=='string')reject();name+=call.function.name;if(!'present_reply'.startsWith(name))reject();}
                if(call.function?.arguments!==undefined){if(typeof call.function.arguments!=='string')reject();args+=call.function.arguments;if(args.length>64000)reject();}
                if(type==='function'&&name==='present_reply'&&args.length>sent){onArguments(args.slice(sent));sent=args.length;}
            }
            if(choice.finish_reason!=null){finish=choice.finish_reason;if(finish!=='tool_calls')reject();}
        }catch(error){failure=error;}
    };
    try {
        while(true){
            signal.throwIfAborted();const chunk=await reader.read();signal.throwIfAborted();
            size+=chunk.value?.byteLength??0;if(size>1000000)throw new Error('DeepSeek 流式数据超过上限');
            pending+=decoder.decode(chunk.value,{stream:!chunk.done});
            let end:number;while((end=pending.indexOf('\n'))>=0){line(pending.slice(0,end).trim());pending=pending.slice(end+1);}
            if(doneMarker||chunk.done){if(pending.trim())line(pending.trim());break;}
        }
        signal.throwIfAborted();if(failure)throw failure;
        if(!doneMarker||finish!=='tool_calls'||type!=='function'||name!=='present_reply'||!args)reject();
        onArguments('',true);
        return {choices:[{finish_reason:finish,message:{tool_calls:[{id,type,function:{name,arguments:args}}]}}]};
    } finally {signal.removeEventListener('abort',abort);await reader.cancel().catch(()=>{});reader.releaseLock();}
}
const nextSlot = new Map<string, number>();
async function officialTool(kind: 'search' | 'fetch', key: string, body: unknown, signal: AbortSignal) {
    const now = Date.now(), slot = Math.max(now, nextSlot.get(kind) || 0);
    nextSlot.set(kind, slot + 210);
    if (slot > now)
        await delay(slot - now, undefined, { signal });
    // Keys are never sent to user page URLs or custom chat proxies by the tool client.
    return withUsageContext({ stage: `tool.${kind}` }, () => observedDeepseekJson(`https://api.deepseek.com/v1/tools/${kind}`, key, body, AbortSignal.any([signal, AbortSignal.timeout(12000)]), kind));
}
export type OfficialSource = {
    title: string;
    url: string;
    summary?: string;
    publishedAt?: string;
    content?: string;
};
export async function searchOfficial(key: string, query: string, count: number, signal: AbortSignal): Promise<OfficialSource[]> {
    if (!query.trim() || Array.from(query).length > 128 || !Number.isInteger(count) || count < 1 || count > 50)
        throw new Error('搜索参数无效');
    const result = await officialTool('search', key, { query, count, need_content: true }, signal);
    if (!Array.isArray(result.results))
        throw new DeepSeekToolError('provider_error', 'DeepSeek 搜索返回格式无效');
    return result.results.slice(0, count).filter((item: any) => typeof item.url === 'string' && publicUrl(item.url)).map((item: any) => ({
        title: String(item.title || item.url).slice(0, 500), url: item.url,
        summary: String(item.summary || item.snippet || '').slice(0, 2000), content: String(item.content || '').slice(0, 8000),
        ...(typeof item.date === 'string' ? { publishedAt: item.date } : {}),
    }));
}
export async function fetchOfficial(key: string, url: string, signal: AbortSignal) {
    if (!publicUrl(url))
        throw new Error('读取地址须为不含凭据的 HTTP(S) URL');
    const result = await officialTool('fetch', key, { url }, signal);
    if (typeof result.content !== 'string')
        throw new DeepSeekToolError('provider_error', 'DeepSeek 读取返回格式无效');
    return { title: String(result.title || url).slice(0, 500), url, content: result.content.slice(0, 24000) };
}

function observeResponse(response: Response, observed: UsageCallResult) {
    observed.httpStatus = response.status;
    observed.requestId = response.headers.get('x-request-id') || response.headers.get('request-id') || undefined;
}
function observePayload(payload: any, observed: UsageCallResult) {
    if (!observed.requestId && typeof payload?.id === 'string') observed.requestId = payload.id;
    const reason = payload?.choices?.[0]?.finish_reason;
    if (typeof reason === 'string') observed.finishReason = reason;
    const source = payload?.usage;
    if (!source || typeof source !== 'object') return;
    observed.providerUsageComplete = Number.isSafeInteger(source.prompt_tokens) && source.prompt_tokens >= 0
        && Number.isSafeInteger(source.completion_tokens) && source.completion_tokens >= 0
        && (source.total_tokens === undefined || (Number.isSafeInteger(source.total_tokens) && source.total_tokens === source.prompt_tokens + source.completion_tokens));
    const units: NonNullable<UsageCallResult['usage']> = {};
    for (const [field, value] of Object.entries({ inputTokens: source.prompt_tokens, outputTokens: source.completion_tokens, totalTokens: source.total_tokens, cacheHitTokens: source.prompt_cache_hit_tokens, cacheMissTokens: source.prompt_cache_miss_tokens, reasoningTokens: source.completion_tokens_details?.reasoning_tokens })) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) (units as any)[field] = value;
    }
    if (Object.keys(units).length) { observed.usage = units; observed.measurement = 'provider'; }
}
function stringCharacters(value: unknown): number {
    if (typeof value === 'string') return value.length;
    if (Array.isArray(value)) return value.reduce((n, item) => n + stringCharacters(item), 0);
    if (value && typeof value === 'object') return Object.values(value).reduce<number>((n, item) => n + stringCharacters(item), 0);
    return 0;
}
function describeCall(url: string, body: any, service: string) {
    let endpointHost: string | undefined;
    let endpointProtocol: string | undefined, endpointPort: string | undefined;
    try { const endpoint = new URL(url); endpointHost = endpoint.hostname; endpointProtocol = endpoint.protocol; endpointPort = endpoint.port; } catch { /* Existing fetch validation owns errors. */ }
    // Overcounts UTF-8 bytes (including tools and all messages) plus protocol framing.
    // This bound is specific to the allowlisted text model, not arbitrary providers.
    const inputTokenUpperBound = Buffer.byteLength(JSON.stringify(body) ?? '', 'utf8') * 2 + 4096 + (Array.isArray(body?.messages) ? body.messages.length * 512 : 0);
    return { provider: 'deepseek', service, model: typeof body?.model === 'string' ? body.model : undefined, inputChars: stringCharacters(body), inputTokenUpperBound, maxTokens: typeof body?.max_tokens === 'number' ? body.max_tokens : undefined, thinking: typeof body?.thinking === 'string' || typeof body?.thinking === 'boolean' ? body.thinking : typeof body?.thinking?.type === 'string' ? body.thinking.type : undefined, endpointHost, endpointProtocol, endpointPort };
}
async function observedDeepseekJson(url: string, key: string, body: unknown, signal: AbortSignal, service: string, options: {rejectTruncated?:boolean;onToolArguments?:(delta:string,final?:boolean)=>void} = {}) {
    signal.throwIfAborted();
    const call = startUsageCall(describeCall(url, body, service));
    const observed: UsageCallResult = { status: 'error', measurement: 'missing' };
    try {
        const result = await deepseekJsonObserved(url, key, body, signal, observed,options.onToolArguments);
        if(options.rejectTruncated&&observed.finishReason==='length')
            throw new Error('本次答复被截断，未接受不完整结果。');
        observed.status = 'success';
        if (service !== 'chat') {
          const billableRequests=service==='search'&&Array.isArray(result.results)?(result.results.length?1:0):service==='fetch'&&typeof result.content==='string'?(result.content.trim()?1:0):undefined;
          observed.usage = { ...observed.usage, requests: 1,...(billableRequests===undefined?{}:{billableRequests}) }; observed.measurement = observed.measurement === 'provider' ? 'mixed' : 'local';
        }
        return result;
    } catch (error) { observed.status = signal.aborted ? 'cancelled' : 'error'; observed.errorCode=usageErrorCode(error,signal,observed.httpStatus); throw error; }
    finally { call.finish(observed); }
}
/** Owner policy: even legacy callers cannot opt back into thinking. */
function withoutThinking(body: unknown): object {
    const { reasoning_effort: _ignored, ...request } = body && typeof body === 'object' ? body as Record<string, unknown> : {};
    return { ...request, thinking: { type: 'disabled' } };
}
export function deepseekJson(url: string, key: string, body: unknown, signal: AbortSignal, options: {rejectTruncated?:boolean} = {}): Promise<any> {
    return observedDeepseekJson(url, key, withoutThinking(body), signal, 'chat', options);
}
/** Same budget/usage/error accounting as JSON, with the official tool SSE contract. */
export function streamDeepseekToolArguments(url:string,key:string,body:object,signal:AbortSignal,onToolArguments:(delta:string,final?:boolean)=>void):Promise<any> {
    return observedDeepseekJson(url,key,{...withoutThinking(body),stream:true,stream_options:{include_usage:true}},signal,'chat',{rejectTruncated:true,onToolArguments});
}
export async function streamDeepseekAnswer(url: string, key: string, body: object, signal: AbortSignal, onDelta: (delta: string) => void, options: {rejectTruncated?:boolean} = {}): Promise<string> {
    signal.throwIfAborted();
    body = withoutThinking(body);
    const call = startUsageCall(describeCall(url, body, 'chat'));
    const observed: UsageCallResult = { status: 'error', measurement: 'missing' };
    try {
        const result = await streamDeepseekAnswerObserved(url, key, body, signal, onDelta, observed);
        // A separate final SSE block may carry usage after finish_reason=length.
        // Consume it before rejecting, so the actual call remains accounted for.
        if(options.rejectTruncated&&observed.finishReason==='length')
            throw new Error('本次答复被截断，未接受不完整结果。');
        observed.status = 'success'; return result;
    }
    catch (error) { observed.status = signal.aborted ? 'cancelled' : 'error'; observed.errorCode=usageErrorCode(error,signal,observed.httpStatus); throw error; }
    finally { call.finish(observed); }
}
