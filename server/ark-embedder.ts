import { usageErrorCode, startUsageCall, type UsageCallResult } from './usage.js';
import { request as httpsRequest } from 'node:https';

type EmbeddingRequest = (url:string, input:{method:string;headers:Record<string,string>;body:string;signal:AbortSignal;redirect?:RequestRedirect})=>Promise<Response>;
/** Same HTTPS origin and certificate verification, without the failed dual-stack
 * connection pool. No pinned IP, redirect, new endpoint or TLS exception. */
export const requestEmbeddingIpv4: EmbeddingRequest = (url, input) => new Promise((resolve,reject)=>{
  if(new URL(url).protocol!=='https:'){reject(new Error('向量恢复连接必须使用HTTPS'));return;}
  const req=httpsRequest(url,{method:input.method,headers:input.headers,signal:input.signal,family:4,agent:false},res=>{
    const chunks:Buffer[]=[];let bytes=0;
    res.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>4*1024*1024){req.destroy(new Error('向量响应超过大小上限'));return;}chunks.push(Buffer.from(chunk));});
    res.on('error',reject);
    res.on('end',()=>{
      const status=res.statusCode||502;
      const headers=Object.fromEntries(Object.entries(res.headers).flatMap(([key,value])=>value===undefined?[]:[[key,Array.isArray(value)?value.join(','):value]]));
      resolve(new Response([204,205,304].includes(status)?null:Buffer.concat(chunks),{status,headers}));
    });
  });
  req.on('error',reject);req.end(input.body);
});
type ArkEmbeddingResponse = {
  data?:
    | { embedding?: number[] }
    | Array<{ embedding?: number[] }>;
};

export class ArkMultimodalEmbeddings {
  readonly batchSize = 1;

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly baseUrl = "https://ark.cn-beijing.volces.com/api/v3",
    private readonly recoveryRequest: EmbeddingRequest = requestEmbeddingIpv4,
  ) {}

  async embedQuery(text: string): Promise<number[]> {
    // Embedding is stateless. Recover a transport failure once inside the same
    // total deadline; an HTTP error is a provider response and is never retried.
    const deadline = Date.now() + 12000;
    try {
      return await this.embedAttempt(text, 6000);
    } catch (error) {
      const failure = error as {name?:string;cause?:{code?:string}};
      const transient = failure.name === 'TimeoutError'
        || ['ETIMEDOUT','ECONNRESET','ECONNREFUSED','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'].includes(failure.cause?.code || '');
      const remaining = deadline - Date.now();
      if (!transient || remaining <= 0) throw error;
      return this.embedAttempt(text, remaining, true);
    }
  }

  private async embedAttempt(text: string, timeoutMs: number, recovery = false): Promise<number[]> {
    const endpoint = new URL(this.baseUrl);
    const requestBody = JSON.stringify({ model: this.model, input: [{ type: 'text', text }] });
    const call = startUsageCall({ provider: 'ark', service: 'embedding', model: this.model, inputChars: text.length, inputTokenUpperBound: Buffer.byteLength(requestBody, 'utf8') * 2 + 4096, endpointHost: endpoint.hostname, endpointProtocol: endpoint.protocol, endpointPort: endpoint.port });
    const observed: UsageCallResult = { status: 'error', measurement: 'missing' };
    try {
      const send:EmbeddingRequest=recovery?this.recoveryRequest:fetch;
      const response = await send(`${this.baseUrl.replace(/\/$/, "")}/embeddings/multimodal`, {
        method: "POST",
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: requestBody,
      });
      observed.httpStatus = response.status;
      observed.requestId = response.headers.get('x-request-id') || undefined;
      const payload = (await response.json()) as ArkEmbeddingResponse & {
        error?: { message?: string; code?: string };
      };
      const source = (payload as any).usage ?? (!Array.isArray(payload.data) ? (payload.data as any)?.usage : undefined);
      if (source) {
        observed.providerUsageComplete = Number.isSafeInteger(source.prompt_tokens) && source.prompt_tokens >= 0
          && (source.total_tokens === undefined || (Number.isSafeInteger(source.total_tokens) && source.total_tokens === source.prompt_tokens));
        const usage: NonNullable<UsageCallResult['usage']> = {};
        if (typeof source.prompt_tokens === 'number' && Number.isFinite(source.prompt_tokens) && source.prompt_tokens >= 0) usage.inputTokens = source.prompt_tokens;
        if (typeof source.total_tokens === 'number' && Number.isFinite(source.total_tokens) && source.total_tokens >= 0) usage.totalTokens = source.total_tokens;
        if (Object.keys(usage).length) { observed.usage = usage; observed.measurement = 'provider'; }
      }
      if (!response.ok) {
        if (payload.error?.code === "ModelNotOpen") {
          throw new Error(`豆包 embedding 模型尚未开通：${this.model}`);
        }
        const detail = payload.error?.message || payload.error?.code || response.statusText;
        throw new Error(`豆包 embedding 调用失败（${response.status}）：${detail}`);
      }
      const embedding = Array.isArray(payload.data)
        ? payload.data[0]?.embedding
        : payload.data?.embedding;
      if (!embedding?.length) throw new Error("豆包 embedding 响应中没有向量数据");
      observed.status = 'success';
      return embedding;
    } catch(error){observed.errorCode=usageErrorCode(error,undefined,observed.httpStatus);throw error;} finally { call.finish(observed); }
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map((text) => this.embedQuery(text)));
  }
}
